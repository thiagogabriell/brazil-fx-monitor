/* Painel simples, pela data do leilão.
 *
 * Três relógios diferentes, porque o Banco Central publica em ritmos
 * diferentes, e a página não finge que são um só:
 *   dólar            -> tempo real, fonte secundária
 *   saldo            -> diário, um dia útil de atraso
 *   operações do BC  -> comunicado no mesmo dia; arquivo mensal confirma depois
 *
 * Cada operação aparece no dia em que o Banco Central a fez, que é a data que a
 * notícia usa. A data em que o dinheiro efetivamente sai, a liquidação, fica
 * embaixo do valor. A conciliação dos saldos, que precisa da liquidação, está
 * nas páginas de detalhe.
 */
'use strict';

window.PAGE = (() => {
  let summary, statement, opsDoc, recent, visible = 30;
  let live = { auctions: [], scheduled: [], at: null, lastProbed: null };
  // Checagem automática: 60 s quando tudo responde; se o site do BC falhar,
  // o intervalo dobra até 5 min e volta a 60 s na primeira resposta boa.
  // Com a aba escondida não consulta nada.
  const AUTO_BASE_MS = 60 * 1000;
  const AUTO_MAX_MS = 5 * 60 * 1000;
  let auto = { intervalMs: AUTO_BASE_MS, nextAt: null, timer: null, ticker: null, running: false };

  const cents = (value) => BFX.usdCents(value);
  const plural = (count, one, many) =>
    `${BFX.number(count)} ${count === 1 ? one : many}`;
  const COMMUNICATION_URL = (number) =>
    'https://www.bcb.gov.br/estabilidadefinanceira/exibenormativo'
    + `?tipo=Comunicado&numero=${encodeURIComponent(number)}`;

  function whenPhrase(date) {
    const days = BFX.daysBetween(date, BFX.todaySaoPaulo());
    if (days <= 0) return 'hoje';
    if (days === 1) return 'ontem';
    return `há ${BFX.number(days)} dias`;
  }

  /* ------------------------------------------------------------- dados */

  /** Dias com operação, pela data do leilão, já com o que veio ao vivo. */
  function opsByDay() {
    const map = new Map(opsDoc.days.map((day) => [day.date, { ...day,
      sold_settles: [...(day.sold_settles || [])],
      lent_returns: [...(day.lent_returns || [])],
      communications: [...(day.communications || [])],
      live: false }]));

    // Só entra o que a automação ainda não gravou, para não contar duas vezes.
    const knownKeys = new Set();
    for (const day of opsDoc.days) {
      for (const number of day.communications || []) knownKeys.add(String(number));
    }
    for (const auction of live.auctions) {
      const number = String((auction.result || auction.announcement || {}).number || '');
      if (!auction.tradeDate || !auction.acceptedCents) continue;
      if (number && knownKeys.has(number)) continue;
      if (auction.tradeDate <= opsDoc.covered_until && !number) continue;
      const day = map.get(auction.tradeDate) || {
        date: auction.tradeDate, sold_usd_cents: 0, lent_usd_cents: 0,
        bought_usd_cents: 0, swap_notional_usd_cents: 0, swap_rollover_usd_cents: 0,
        swap_starts: [], sold_settles: [],
        lent_returns: [], operation_count: 0, provisional: true,
        communications: [], balance_liquidity_usd: null, balance_cash_usd: null,
        live: true
      };
      day.live = true;
      day.operation_count += 1;
      if (auction.category === 'spot_sale') {
        day.sold_usd_cents += auction.acceptedCents;
        if (auction.settlementDate && !day.sold_settles.includes(auction.settlementDate)) {
          day.sold_settles.push(auction.settlementDate);
        }
      } else if (auction.category === 'sale_with_repurchase') {
        day.lent_usd_cents += auction.acceptedCents;
        day.lent_returns.push({
          amount_usd_cents: auction.acceptedCents,
          settlement_date: auction.settlementDate,
          maturity_date: auction.maturityDate
        });
      } else if (auction.category === 'spot_purchase') {
        day.bought_usd_cents += auction.acceptedCents;
      } else if (String(auction.category).startsWith('swap')) {
        day.swap_notional_usd_cents += auction.acceptedCents;
        if (auction.purpose === 'rolagem') {
          day.swap_rollover_usd_cents = (day.swap_rollover_usd_cents || 0) + auction.acceptedCents;
          day.swap_starts = day.swap_starts || [];
          if (auction.settlementDate && !day.swap_starts.includes(auction.settlementDate)) {
            day.swap_starts.push(auction.settlementDate);
          }
        }
      }
      if (number && !day.communications.includes(number)) day.communications.push(number);
      map.set(auction.tradeDate, day);
    }
    return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  function sumSince(days, field, fromDate) {
    return days
      .filter((day) => !fromDate || day.date >= fromDate)
      .reduce((total, day) => total + (day[field] || 0), 0);
  }

  function countSince(days, field, fromDate) {
    return days.filter((day) => (!fromDate || day.date >= fromDate) && day[field] > 0).length;
  }

  function daysAgo(n) {
    return new Date(Date.parse(BFX.todaySaoPaulo()) - n * 86400000).toISOString().slice(0, 10);
  }

  /* ---------------------------------------------------------- headline */

  function renderHeadline() {
    const days = opsByDay();
    const reserves = summary.reserves.liquidity || summary.reserves.cash;
    const gap = summary.concept_gap;
    const soldDays = days.filter((day) => day.sold_usd_cents > 0);
    const last = soldDays[soldDays.length - 1] || null;
    const lentDays = days.filter((day) => day.lent_usd_cents > 0);
    const lastLent = lentDays[lentDays.length - 1] || null;
    const year = BFX.todaySaoPaulo().slice(0, 4) + '-01-01';
    const open = summary.interventions.open_temporary;

    // Linhas já leiloadas cuja liquidação ainda não aconteceu: o dinheiro
    // ainda não saiu, mas já tem dia para sair.
    const today = BFX.todaySaoPaulo();
    const pendingLent = days.flatMap((day) => day.lent_returns || [])
      .filter((leg) => leg.settlement_date && leg.settlement_date >= today
        && leg.settlement_date > (open.as_of || ''))
      .reduce((total, leg) => total + leg.amount_usd_cents, 0);

    document.getElementById('headline').innerHTML = `
      <div class="box box--wide">
        <p class="label">Última vez que o BC vendeu dólar de vez</p>
        <div class="big neg">${last ? cents(last.sold_usd_cents) : 'US$ 0'}</div>
        <p class="sub">
          ${last
            ? `Leilão de <strong>${BFX.date(last.date, { withWeekday: true })}</strong>,
               ${whenPhrase(last.date)}${last.sold_settles.length
                 ? `, com o dinheiro saindo em ${last.sold_settles.map(BFX.date).join(' e ')}`
                 : ''}.
               ${last.live ? 'Encontrado agora, consultando o Banco Central direto do seu navegador. '
                 : last.provisional ? 'Vem do comunicado que o Banco Central publicou no dia do leilão. ' : ''}
               Em todos os dias úteis desde então a venda de vez publicada foi zero.`
            : 'Nenhuma venda definitiva no período carregado.'}
        </p>
      </div>

      <div class="box">
        <p class="label">Vendeu de vez em 12 meses</p>
        <div class="mid neg">${cents(sumSince(days, 'sold_usd_cents', daysAgo(365)))}</div>
        <p class="sub">
          Em ${plural(countSince(days, 'sold_usd_cents', daysAgo(365)), 'dia', 'dias')}.
          Em ${BFX.todaySaoPaulo().slice(0, 4)}:
          ${cents(sumSince(days, 'sold_usd_cents', year))} em
          ${plural(countSince(days, 'sold_usd_cents', year), 'dia', 'dias')}.
          Desde ${BFX.date(days[0] ? days[0].date : null)}:
          ${cents(sumSince(days, 'sold_usd_cents', null))}.
        </p>
      </div>

      <div class="box">
        <p class="label">Emprestou com data para voltar</p>
        <div class="mid" style="color:var(--warn)">${cents(sumSince(days, 'lent_usd_cents', daysAgo(30)))}</div>
        <p class="sub">
          Em 30 dias, em ${plural(countSince(days, 'lent_usd_cents', daysAgo(30)), 'leilão de linha', 'leilões de linha')}.
          ${lastLent ? `O último foi em <strong>${BFX.date(lastLent.date)}</strong>, ${cents(lastLent.lent_usd_cents)},
            voltando em ${[...new Set(lastLent.lent_returns.map((l) => l.maturity_date).filter(Boolean))].map(BFX.date).join(' e ') || 'data não informada'}.` : ''}
          Fora da reserva hoje: <strong>${cents(open.outstanding_usd_cents)}</strong>
          (posição de ${BFX.date(open.as_of)})${pendingLent
            ? `, mais ${cents(pendingLent)} já leiloados e saindo nos próximos dias`
            : ''}.
        </p>
      </div>

      <div class="box">
        <p class="label">Quanto ainda tem</p>
        <div class="mid">${BFX.usd(reserves.current_usd)}</div>
        <p class="sub">
          Saldo de ${BFX.date(reserves.reference_date)}, no conceito liquidez, que é o
          número que o Banco Central e a imprensa usam.
          ${gap && gap.liquidity_minus_cash_usd
            ? `Descontando o que está emprestado, ${BFX.usd(gap.open_line_operations_usd)},
               ficam ${BFX.usd(reserves.current_usd - gap.liquidity_minus_cash_usd)} em caixa.`
            : ''}
          Em 12 meses ${reserves.changes['365'].change_pct >= 0 ? 'subiu' : 'caiu'}
          ${BFX.usd(Math.abs(reserves.changes['365'].change))}
          (${BFX.pct(reserves.changes['365'].change_pct)}).
        </p>
      </div>`;
  }

  /* ---------------------------------------------------------- anunciados */

  const CATEGORY_LABEL = {
    spot_sale: 'venda de vez',
    spot_purchase: 'compra de dólares',
    sale_with_repurchase: 'leilão de linha, empréstimo com volta',
    swap_traditional: 'swap cambial tradicional',
    swap_reverse: 'swap cambial reverso'
  };

  /** Qual campo do dia prova que o resultado daquele anúncio já saiu. Enquanto
   * o resultado não chega, o anúncio é só um teto e fica na faixa azul; depois
   * que chega, o valor aceito está na tabela e repetir "ainda sem resultado"
   * contradiz a própria página. */
  const RESULT_FIELD = {
    spot_sale: 'sold_usd_cents',
    spot_purchase: 'bought_usd_cents',
    sale_with_repurchase: 'lent_usd_cents',
    swap_traditional: 'swap_notional_usd_cents',
    swap_reverse: 'swap_notional_usd_cents'
  };

  function renderScheduled() {
    const resolved = new Map(opsByDay().map((day) => [day.date, day]));
    const hasResult = (item) => {
      const day = resolved.get(item.date);
      const field = RESULT_FIELD[item.category];
      return Boolean(day && field && (day[field] || 0) > 0);
    };
    const fromFile = ((recent && recent.scheduled) || []).map((item) => ({
      date: item.auction_date, category: item.category, ceiling: item.ceiling_usd_cents,
      settlement: item.settlement_date, number: item.communication_number, url: item.url, live: false
    }));
    const known = new Set(fromFile.map((item) => String(item.number)));
    const rows = fromFile.concat(live.scheduled
      .filter((item) => !known.has(String(item.number)))
      .map((item) => ({ date: item.auctionDate, category: item.category, ceiling: item.ceilingCents,
        settlement: item.settlementDate, number: item.number, url: item.url, live: true })))
      .filter((item) => item.date >= BFX.todaySaoPaulo() && !hasResult(item))
      .sort((a, b) => a.date.localeCompare(b.date));

    const container = document.getElementById('scheduled');
    if (!rows.length) { container.innerHTML = ''; return; }
    container.innerHTML = `
      <div class="lag" style="border-left-color:var(--info)">
        <strong>Anunciado, ainda sem resultado.</strong>
        O valor é o <strong>teto</strong>; o que foi aceito sai no comunicado de resultado,
        minutos depois do leilão, e só então entra na tabela.
        <ul class="plain" style="margin-top:8px">
          ${rows.map((item) => `<li>
            <strong>${BFX.date(item.date, { withWeekday: true })}</strong>:
            ${BFX.escapeHtml(CATEGORY_LABEL[item.category] || 'operação de câmbio')}, até
            <strong>${item.ceiling === null || item.ceiling === undefined ? 'valor não informado' : cents(item.ceiling)}</strong>
            ${item.settlement ? `, dinheiro sai em ${BFX.date(item.settlement)}` : ''}
            · <a href="${BFX.escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">comunicado ${BFX.escapeHtml(String(item.number))}</a>
            ${item.live ? '<span class="badge badge--preliminary">ao vivo</span>' : ''}
          </li>`).join('')}
        </ul>
      </div>`;
  }

  function renderLag() {
    document.getElementById('lag').innerHTML = `
      <strong>Como ler.</strong>
      <em>Vendeu de vez</em> é dinheiro que saiu e não volta: é o gasto.
      <em>Emprestou</em> é o leilão de linha: o dólar sai do caixa com data marcada para
      voltar, por isso a imprensa fala "BC vendeu" e o saldo oficial (conceito liquidez)
      não cai. Os dois aparecem lado a lado, cada um no <strong>dia do leilão</strong>,
      que é a data da notícia; a data em que o dinheiro realmente se move fica embaixo
      do valor.
      <br><br>
      <strong>De onde vem.</strong>
      Até ${BFX.date(opsDoc.consolidated_until)}, do arquivo mensal consolidado do Banco
      Central. De lá até ${BFX.date(opsDoc.covered_until)}, dos comunicados publicados no
      mesmo dia do leilão, marcados como provisórios até o arquivo mensal confirmá-los.
      ${summary.concept_gap && summary.concept_gap.matches
        ? `Conferência contra o próprio BC: a diferença entre os dois conceitos de reserva,
           ${BFX.usd(summary.concept_gap.liquidity_minus_cash_usd)}, é exatamente o total
           emprestado em aberto. Os dois números batem.`
        : ''}`;
  }

  /* -------------------------------------------------------------- tabela */

  function rowHtml(day, balanceDay) {
    const sold = day.sold_usd_cents || 0;
    const lent = day.lent_usd_cents || 0;
    const swap = day.swap_notional_usd_cents || 0;
    // Um selo só por dia, apontando para o primeiro comunicado; os demais
    // ficam no título. Dois leilões no mesmo dia não são dois avisos.
    const numbers = day.communications || [];
    const state = numbers.length
      ? `<a href="${COMMUNICATION_URL(numbers[0])}" target="_blank" rel="noopener noreferrer"
            class="state"
            title="${BFX.escapeHtml('Comunicado' + (numbers.length > 1 ? 's ' : ' ') + numbers.join(', ') + '. Vale até o arquivo mensal confirmar.')}">provisório</a>`
      : '<span class="state" title="Vale até o arquivo mensal confirmar.">provisório</span>';
    const returns = [...new Set((day.lent_returns || []).map((l) => l.maturity_date).filter(Boolean))];
    const balance = balanceDay ? balanceDay.closing_usd : day.balance_liquidity_usd;
    const change = balanceDay ? balanceDay.variation_usd : null;
    const trend = BFX.trend(change);
    const dates = (list) => list.map(BFX.date).join(', ');
    const swapNote = !swap ? ''
      : (day.swap_rollover_usd_cents || 0) >= swap
        ? `renova o que vence em ${dates(day.swap_starts || []) || 'data não informada'}`
        : day.swap_rollover_usd_cents ? `${cents(day.swap_rollover_usd_cents)} é renovação` : '';
    return `<tr>
      <td><span class="day">${BFX.date(day.date, { withWeekday: true })}</span>
          ${day.provisional ? state : ''}
          ${day.live ? '<span class="state">ao vivo</span>' : ''}</td>
      <td class="lead ${sold ? 'neg' : 'neutral'}">
        ${sold ? cents(sold) : 'US$ 0'}
        ${sold && day.sold_settles.length ? `<span class="note">sai em ${dates(day.sold_settles)}</span>` : ''}
      </td>
      <td class="${lent ? '' : 'neutral'}" style="${lent ? 'color:var(--warn)' : ''}">
        ${lent ? cents(lent) : '—'}
        ${lent && returns.length ? `<span class="note">volta em ${dates(returns)}</span>` : ''}
      </td>
      <td class="neutral" style="${swap ? 'color:var(--notional)' : ''}">
        ${swap ? cents(swap) : '—'}
        ${swapNote ? `<span class="note">${swapNote}</span>` : ''}
      </td>
      <td>${BFX.usd(balance)}</td>
      <td class="${trend.cls}">${change === null || change === undefined ? '—' : BFX.usd(change, { sign: true })}</td>
    </tr>`;
  }

  function renderTable() {
    const onlyOps = document.getElementById('only-spending').checked;
    const days = opsByDay();
    const byDate = new Map(days.map((day) => [day.date, day]));
    const balances = new Map(statement.days.map((day) => [day.date, day]));

    let rows;
    if (onlyOps) {
      rows = days.filter((day) => day.sold_usd_cents > 0 || day.lent_usd_cents > 0)
        .map((day) => rowHtml(day, balances.get(day.date)));
    } else {
      rows = statement.days.slice(-visible).map((balanceDay) => {
        const day = byDate.get(balanceDay.date) || {
          date: balanceDay.date, sold_usd_cents: 0, lent_usd_cents: 0,
          swap_notional_usd_cents: 0, sold_settles: [], lent_returns: [],
          communications: [], provisional: false
        };
        return rowHtml(day, balanceDay);
      });
    }
    rows.reverse();
    document.getElementById('rows').innerHTML = rows.join('')
      || '<tr><td colspan="6" class="pending">Nenhum dia no período.</td></tr>';

    // Com o filtro ligado a tabela pula dias, e um dia pulado parece dado que
    // faltou. Dizer quantos ficaram de fora, e por quê, evita essa leitura.
    const count = onlyOps
      ? days.filter((day) => day.sold_usd_cents > 0 || day.lent_usd_cents > 0).length
      : rows.length;
    const hiddenSwap = onlyOps
      ? days.filter((day) => !(day.sold_usd_cents > 0 || day.lent_usd_cents > 0)
          && (day.swap_notional_usd_cents || 0) > 0).length
      : 0;
    document.getElementById('row-count').textContent = onlyOps
      ? `${plural(count, 'dia', 'dias')} com venda ou empréstimo desde ${BFX.date(days[0] ? days[0].date : null)}, toda a série.`
        + (hiddenSwap ? ` ${plural(hiddenSwap, 'dia', 'dias')} só com swap ${hiddenSwap === 1 ? 'está escondido' : 'estão escondidos'}: desmarque para ver.` : '')
      : `${plural(count, 'dia útil', 'dias úteis')}, do mais recente para o mais antigo.`;
    document.getElementById('day-buttons').hidden = onlyOps;
    document.querySelectorAll('[data-days]').forEach((button) => {
      button.classList.toggle('btn--active', Number(button.dataset.days) === visible);
    });
  }

  /* ------------------------------------------------------------ ao vivo */

  async function runRefresh(button, { automatic = false } = {}) {
    const status = document.getElementById('checked');
    const original = button.textContent;
    if (auto.running) return;
    auto.running = true;
    let healthy = false;
    button.disabled = true;
    button.textContent = 'Consultando o BC…';
    try {
      const result = await BFXLive.refresh({
        lastCommunication: live.lastProbed || (recent && recent.last_communication_number) || null,
        onProgress: (n) => { button.textContent = `Consultando o BC… (${n})`; },
        auto: automatic
      });
      healthy = result.ok;
      live.lastProbed = result.lastProbed;
      live.at = new Date();
      live.auctions = result.auctions;
      live.scheduled = result.scheduled;

      // Cada conceito recebe só a própria série; nunca caixa dentro de liquidez.
      for (const concept of ['liquidity', 'cash']) {
        const series = (result.reserves && result.reserves[concept]) || [];
        const newest = series[series.length - 1];
        const block = summary.reserves[concept];
        if (newest && block && newest.date > block.reference_date) {
          block.current_usd = newest.valueUsd;
          block.reference_date = newest.date;
          const base = block.changes && block.changes['365'];
          if (base && base.from_value) {
            base.change = newest.valueUsd - base.from_value;
            base.change_pct = ((newest.valueUsd - base.from_value) / base.from_value) * 100;
          }
        }
      }

      renderHeadline(); renderScheduled(); renderTable();

      const fresh = result.auctions.filter((a) => a.category === 'spot_sale' || a.category === 'sale_with_repurchase');
      const warn = (result.warnings || []).length
        ? ` · <span class="na">${BFX.escapeHtml(result.warnings.join('; '))}</span>` : '';
      status.innerHTML = result.ok
        ? `Banco Central consultado às ${live.at.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`
          + (fresh.length ? ` · <strong>${fresh.length} operação(ões) nova(s) encontrada(s)</strong>` : ' · nada de novo além do que já estava na tela')
          + warn
        : `<span class="na">consulta parcial: ${BFX.escapeHtml(result.errors.join('; '))}</span>`;
    } catch (error) {
      status.innerHTML = `<span class="na">não foi possível consultar o Banco Central agora: ${BFX.escapeHtml(error.message)}</span>`;
    } finally {
      button.disabled = false;
      button.textContent = original;
      auto.running = false;
      scheduleAuto(healthy);
    }
  }

  function scheduleAuto(healthy) {
    clearTimeout(auto.timer);
    auto.intervalMs = healthy ? AUTO_BASE_MS : Math.min(auto.intervalMs * 2, AUTO_MAX_MS);
    auto.nextAt = Date.now() + auto.intervalMs;
    auto.timer = setTimeout(() => {
      if (document.hidden) { auto.nextAt = null; return; }
      runRefresh(document.getElementById('refresh'), { automatic: true });
    }, auto.intervalMs);
  }

  function paintCountdown() {
    const element = document.getElementById('next-check');
    if (!element) return;
    if (document.hidden || !auto.nextAt) { element.textContent = auto.nextAt ? '' : 'pausado com a aba escondida'; return; }
    const seconds = Math.max(0, Math.round((auto.nextAt - Date.now()) / 1000));
    element.textContent = auto.running ? 'consultando…' : `próxima consulta em ${seconds} s`;
  }

  function paintQuote(quote) {
    const element = document.getElementById('usd');
    if (!quote || !quote.ok) {
      element.innerHTML = '<span class="na">dólar ao vivo indisponível</span>';
      return;
    }
    const trend = BFX.trend(quote.changePct, { invert: true });
    element.innerHTML = `Dólar <strong>${BFX.escapeHtml(BFX.brl(quote.bid, 4))}</strong> `
      + `<span class="${trend.cls}">${BFX.escapeHtml(BFX.pct(quote.changePct))}</span> `
      + `<span style="color:var(--text-dim)">· ao vivo, fonte de mercado</span>`;
  }

  /* ---------------------------------------------------------------- boot */

  async function reload() {
    [summary, statement, opsDoc, recent] = await Promise.all([
      BFX.reload('data/indicators/summary.json'),
      BFX.reload('data/reserves/statement-latest-liquidity.json'),
      BFX.reload('data/indicators/operations-by-day.json'),
      BFX.reload('data/interventions/recent-auctions.json', { optional: true })
    ]);
    renderHeadline(); renderScheduled(); renderLag(); renderTable();
  }

  async function init() {
    await reload();

    document.getElementById('day-buttons').addEventListener('click', (event) => {
      const button = event.target.closest('[data-days]');
      if (!button) return;
      visible = Number(button.dataset.days);
      BFX.store('homeDays', visible);
      renderTable();
    });
    const stored = Number(BFX.recall('homeDays', 30));
    if ([7, 30, 90, 540].includes(stored)) visible = stored;

    const onlyOps = document.getElementById('only-spending');
    onlyOps.checked = BFX.recall('onlySpending', true);
    onlyOps.addEventListener('change', () => { BFX.store('onlySpending', onlyOps.checked); renderTable(); });
    renderTable();

    document.getElementById('export').addEventListener('click', () => {
      const days = opsByDay().filter((day) => day.sold_usd_cents > 0 || day.lent_usd_cents > 0 || day.swap_notional_usd_cents > 0);
      BFX.exportCsv('operacoes-do-bc-por-dia.csv', days.slice().reverse(), [
        { label: 'dia_do_leilao', value: 'date' },
        { label: 'vendeu_de_vez_usd', value: (d) => d.sold_usd_cents / 100 },
        { label: 'dinheiro_sai_em', value: (d) => (d.sold_settles || []).join(' ') },
        { label: 'emprestou_usd', value: (d) => d.lent_usd_cents / 100 },
        { label: 'volta_em', value: (d) => [...new Set((d.lent_returns || []).map((l) => l.maturity_date).filter(Boolean))].join(' ') },
        { label: 'swap_nocional_usd', value: (d) => d.swap_notional_usd_cents / 100 },
        { label: 'saldo_liquidez_usd', value: 'balance_liquidity_usd' },
        { label: 'saldo_caixa_usd', value: 'balance_cash_usd' },
        { label: 'fonte', value: (d) => (d.provisional ? 'comunicado (provisorio)' : 'arquivo mensal') },
        { label: 'comunicados', value: (d) => (d.communications || []).join(' ') }
      ]);
    });

    const refresh = document.getElementById('refresh');
    refresh.addEventListener('click', () => runRefresh(refresh));
    runRefresh(refresh);
    auto.ticker = setInterval(paintCountdown, 1000);
    document.addEventListener('visibilitychange', () => {
      // Voltou para a aba: consulta na hora em vez de esperar o relógio.
      if (!document.hidden && (!auto.nextAt || auto.nextAt <= Date.now())) runRefresh(refresh, { automatic: true });
      paintCountdown();
    });

    window.addEventListener('bfx:quote', (event) => paintQuote(event.detail));
    if (BFX.lastQuote()) paintQuote(BFX.lastQuote());
    setInterval(() => { reload().catch(() => {}); }, 10 * 60 * 1000);
  }

  return { init };
})();
