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
  // Períodos oferecidos; 0 é a série inteira. O padrão é 30 dias: abrir em
  // 27 anos é a mesma coisa que não ter resposta.
  const PERIODS = [30, 90, 365, 0];
  let live = { auctions: [], scheduled: [], at: null, okAt: null, lastProbed: null };
  // Checagem automática: 60 s quando tudo responde; se o site do BC falhar,
  // o intervalo dobra até 5 min e volta a 60 s na primeira resposta boa.
  // Com a aba escondida não consulta nada.
  const AUTO_BASE_MS = 60 * 1000;
  const AUTO_MAX_MS = 3 * 60 * 1000;
  let auto = { intervalMs: AUTO_BASE_MS, nextAt: null, timer: null, ticker: null, running: false, queued: false };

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
    const open = summary.interventions.open_temporary;
    const change = reserves.changes['365'];

    // Linhas ja leiloadas cuja liquidacao ainda nao aconteceu: o dinheiro
    // ainda nao saiu, mas ja tem dia para sair.
    const today = BFX.todaySaoPaulo();
    const pending = days.flatMap((day) => day.lent_returns || [])
      .filter((leg) => leg.settlement_date && leg.settlement_date >= today
        && leg.settlement_date > (open.as_of || ''));
    const pendingLent = pending.reduce((total, leg) => total + leg.amount_usd_cents, 0);
    const pendingDates = [...new Set(pending.map((leg) => leg.settlement_date))].sort();

    const sold12 = sumSince(days, 'sold_usd_cents', daysAgo(365));
    const sold24 = sumSince(days, 'sold_usd_cents', daysAgo(730));
    const soldPrev = Math.max(0, sold24 - sold12);
    const soldDaysCount = countSince(days, 'sold_usd_cents', daysAgo(365));

    // A frase que o leitor veio buscar: ele chegou de uma noticia que diz
    // "BC vendeu X". Se o X foi emprestimo, a pagina fala isso de cara.
    const newsy = lastLent && (!last || lastLent.date >= last.date) ? lastLent : null;
    const answer = newsy
      ? `A operação mais recente foi em <strong>${BFX.date(newsy.date, { withWeekday: true })}</strong>:
         ${cents(newsy.lent_usd_cents)} em <strong>leilão de linha</strong>, que a imprensa
         costuma chamar de venda. Esse dólar tem data marcada para voltar
         (${[...new Set(newsy.lent_returns.map((l) => l.maturity_date).filter(Boolean))].map(BFX.date).join(' e ') || 'data não informada'}),
         então não é gasto e não derruba o saldo acima.`
      : last
        ? `A operação mais recente foi em <strong>${BFX.date(last.date, { withWeekday: true })}</strong>:
           ${cents(last.sold_usd_cents)} em venda de vez. Esse dólar saiu e não volta.`
        : 'Nenhuma operação no período carregado.';

    document.getElementById('headline').innerHTML = `
      <div class="card card--hero">
        <div>
          <p class="card__label">Quanto ainda tem</p>
          <div class="big">${BFX.usd(reserves.current_usd)}</div>
          <p class="sub">
            Saldo de ${BFX.date(reserves.reference_date)} no conceito liquidez, ou seja,
            contando também o que está emprestado e ainda vai voltar. É o número que o
            Banco Central e a imprensa usam.
            ${gap && gap.liquidity_minus_cash_usd
              ? `Tirando o que está emprestado, ficam
                 ${BFX.usd(reserves.current_usd - gap.liquidity_minus_cash_usd)} em caixa.`
              : ''}
          </p>
        </div>
        <div>
          <p class="card__label">Saiu de vez em 12 meses</p>
          <div class="mid neg">${cents(sold12)}</div>
          <p class="sub">
            Em ${plural(soldDaysCount, 'dia', 'dias')} de venda definitiva.
            Nos 12 meses anteriores ${soldPrev > 0 ? `foram ${cents(soldPrev)}` : 'não houve nenhuma'}.
            O saldo ${change.change >= 0 ? 'subiu' : 'caiu'} ${BFX.usd(Math.abs(change.change))}
            no mesmo período, porque ele também se mexe sozinho com o câmbio e o rendimento.
          </p>
        </div>
        <p class="answer">${answer}</p>
      </div>

      <div class="card">
        <p class="card__label">Emprestado, ainda fora</p>
        <div class="mid" style="color:var(--warn)">${cents(open.outstanding_usd_cents)}</div>
        <p class="sub">
          Posição de ${BFX.date(open.as_of)}, em
          ${plural(open.count || 0, 'leilão de linha', 'leilões de linha')} que ainda não
          venceram. Esse dinheiro volta para a reserva nas datas já contratadas.
        </p>
      </div>

      <div class="card">
        <p class="card__label">Já leiloado, ainda saindo</p>
        <div class="mid" style="color:var(--warn)">${cents(pendingLent)}</div>
        <p class="sub">
          ${pendingLent
            ? `Leilões já fechados cujo dinheiro sai
               ${pendingDates.length === 1 ? 'em' : 'entre'} ${pendingDates.map(BFX.date).join(' e ')}.
               Ainda não aparece no saldo acima.`
            : 'Nenhum leilão fechado com dinheiro a sair nos próximos dias.'}
        </p>
      </div>

      <div class="card">
        <p class="card__label">Última venda de vez</p>
        <div class="mid neg">${last ? cents(last.sold_usd_cents) : cents(0)}</div>
        <p class="sub">
          ${last
            ? `Leilão de <strong>${BFX.date(last.date)}</strong>, ${whenPhrase(last.date)}${
                last.sold_settles.length
                  ? `, com o dinheiro saindo em ${last.sold_settles.map(BFX.date).join(' e ')}`
                  : ''}.
               Em todos os dias úteis desde então a venda de vez foi zero.`
            : 'Nenhuma venda definitiva no período carregado.'}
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
      <div class="notice notice--info">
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
      <strong>De onde vêm estes números.</strong>
      Até ${BFX.date(opsDoc.consolidated_until)}, do arquivo mensal consolidado do Banco
      Central. De lá até ${BFX.date(opsDoc.covered_until)}, dos comunicados que o Banco
      Central publica no mesmo dia do leilão, marcados como provisórios até o arquivo
      mensal confirmá-los.
      ${summary.concept_gap && summary.concept_gap.matches
        ? `Conferência contra o próprio BC: a diferença entre os dois conceitos de reserva,
           ${BFX.usd(summary.concept_gap.liquidity_minus_cash_usd)}, é exatamente o total
           emprestado em aberto. Os dois números batem.`
        : ''}`;
  }

  /** Uma unidade por coluna, declarada no cabecalho. Misturar "mi" e "bi" na
   * mesma coluna faz o numero menor parecer maior para quem nao e do ramo:
   * US$ 675,51 mi aparecia logo acima de US$ 1,00 bi. */
  const UNIT_CENTS = { bi: 1e11, mi: 1e8 };
  function inUnit(cents, unit) {
    if (!cents) return '0';
    return BFX.number((cents || 0) / UNIT_CENTS[unit], 2);
  }

  function rowHtml(day, balanceDay, units) {
    const sold = day.sold_usd_cents || 0;
    const lent = day.lent_usd_cents || 0;
    const swap = day.swap_notional_usd_cents || 0;
    const numbers = day.communications || [];
    const returns = [...new Set((day.lent_returns || []).map((l) => l.maturity_date).filter(Boolean))];
    const balance = balanceDay ? balanceDay.closing_usd : day.balance_liquidity_usd;
    const change = balanceDay ? balanceDay.variation_usd : null;
    const trend = BFX.trend(change);
    const dates = (list) => list.map(BFX.date).join(', ');

    // "provisorio" e estado e nao leva a lugar nenhum; o link e o numero do
    // comunicado, com alvo de toque proprio.
    const state = day.provisional
      ? `<span class="state">provisório</span>${numbers.length
          ? ` <a class="source-link" href="${COMMUNICATION_URL(numbers[0])}" target="_blank" rel="noopener noreferrer"
                >comunicado ${BFX.escapeHtml(String(numbers[0]))}<span aria-hidden="true">&#8599;</span><span class="visually-hidden">, abre o site do Banco Central</span></a>`
          : ''}`
      : '';

    const swapNote = !swap ? ''
      : (day.swap_rollover_usd_cents || 0) >= swap
        ? `renova o que vence em ${dates(day.swap_starts || []) || 'data não informada'}`
        : day.swap_rollover_usd_cents ? `${inUnit(day.swap_rollover_usd_cents, units.money)} é renovação` : '';

    return `<tr>
      <td data-label="Dia">
        <span class="day">${BFX.date(day.date, { withWeekday: true })}</span>
        ${state}
        ${day.live ? '<span class="state">ao vivo</span>' : ''}
      </td>
      <td class="${sold ? 'lead neg' : 'quiet'}" data-label="Vendeu de vez · US$ ${units.money}">
        ${inUnit(sold, units.money)}
        ${sold && day.sold_settles.length ? `<span class="note">sai em ${dates(day.sold_settles)}</span>` : ''}
      </td>
      <td class="${lent ? '' : 'quiet'}" style="${lent ? 'color:var(--warn)' : ''}" data-label="Emprestou · US$ ${units.money}">
        ${inUnit(lent, units.money)}
        ${lent && returns.length ? `<span class="note">volta em ${dates(returns)}</span>` : ''}
      </td>
      <td class="${swap ? '' : 'quiet'}" style="${swap ? 'color:var(--notional)' : ''}" data-label="Swap · US$ ${units.money}">
        ${inUnit(swap, units.money)}
        ${swapNote ? `<span class="note">${swapNote}</span>` : ''}
      </td>
      <td data-label="Quanto tinha · US$ ${units.balance}">${balance === null || balance === undefined
        ? '<span class="quiet" title="O Banco Central ainda não publicou o saldo deste dia">—</span>'
        : inUnit(Math.round(balance * 100), units.balance)}</td>
      <td class="${change === null || change === undefined ? 'quiet' : trend.cls}" data-label="Mudança · US$ ${units.change}">${
        change === null || change === undefined
          ? '<span class="quiet">—</span>'
          : `${change >= 0 ? '+' : '−'}${inUnit(Math.abs(Math.round(change * 100)), units.change)}`
      }</td>
    </tr>`;
  }

  function visibleDays() {
    const onlyOps = document.getElementById('only-spending').checked;
    const days = opsByDay();
    const limit = visible > 0 ? daysAgo(visible) : null;
    const inRange = (date) => !limit || date >= limit;
    if (onlyOps) {
      return days.filter((day) => inRange(day.date)
        && (day.sold_usd_cents > 0 || day.lent_usd_cents > 0)).reverse();
    }
    const byDate = new Map(days.map((day) => [day.date, day]));
    return statement.days.filter((d) => inRange(d.date)).map((balanceDay) => byDate.get(balanceDay.date) || {
      date: balanceDay.date, sold_usd_cents: 0, lent_usd_cents: 0,
      swap_notional_usd_cents: 0, sold_settles: [], lent_returns: [],
      communications: [], provisional: false
    }).reverse();
  }

  function renderTable() {
    const onlyOps = document.getElementById('only-spending').checked;
    const days = opsByDay();
    const balances = new Map(statement.days.map((day) => [day.date, day]));
    const rows = visibleDays();

    // A unidade de cada coluna sai do maior valor que a coluna vai mostrar.
    const maxMoney = rows.reduce((m, d) => Math.max(m,
      d.sold_usd_cents || 0, d.lent_usd_cents || 0, d.swap_notional_usd_cents || 0), 0);
    const units = {
      money: maxMoney >= 1e11 ? 'bi' : 'mi',
      balance: 'bi',
      change: 'mi'
    };
    paintUnits(units);

    document.getElementById('rows').innerHTML =
      rows.map((day) => rowHtml(day, balances.get(day.date), units)).join('')
      || '<tr><td colspan="6" class="pending">Nenhum dia no período escolhido.</td></tr>';

    const hiddenSwap = onlyOps
      ? days.filter((day) => !(day.sold_usd_cents > 0 || day.lent_usd_cents > 0)
          && (day.swap_notional_usd_cents || 0) > 0
          && (visible <= 0 || day.date >= daysAgo(visible))).length
      : 0;
    const period = visible > 0 ? `nos últimos ${plural(visible, 'dia', 'dias')}` : 'em toda a série';
    document.getElementById('row-count').textContent = onlyOps
      ? `${plural(rows.length, 'dia', 'dias')} com venda ou empréstimo ${period}.`
        + (hiddenSwap ? ` ${plural(hiddenSwap, 'dia', 'dias')} só com swap ${hiddenSwap === 1 ? 'está escondido' : 'estão escondidos'}: desmarque para ver.` : '')
      : `${plural(rows.length, 'dia útil', 'dias úteis')} ${period}, do mais recente para o mais antigo.`;

    pintarSilencio(days);

    document.getElementById('table-caption').textContent = onlyOps
      ? `Dias com venda ou empréstimo de dólar pelo Banco Central, ${period}`
      : `Operações do Banco Central e saldo das reservas, ${period}`;
    document.getElementById('table-note').textContent = rows.length
      ? `Valores em US$ ${units.money === 'bi' ? 'bilhões' : 'milhões'}; saldo em US$ bilhões; mudança em US$ milhões.`
      : '';

    document.querySelectorAll('[data-days]').forEach((button) => {
      const on = Number(button.dataset.days) === visible;
      button.classList.toggle('btn--active', on);
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  /** Dia parado não é página parada. Quando o Banco Central passa dias sem
   * vender nem emprestar, a tabela fica idêntica e parece travada, então a
   * página diz em uma frase o que está acontecendo, com as duas datas: a do
   * último movimento e a do último saldo publicado. */
  function pintarSilencio(days) {
    const elemento = document.getElementById('quiet-note');
    if (!elemento) return;
    const comDinheiro = days.filter((d) => (d.sold_usd_cents || 0) > 0 || (d.lent_usd_cents || 0) > 0);
    const ultimo = comDinheiro[comDinheiro.length - 1];
    const dias = ultimo ? BFX.daysBetween(ultimo.date, BFX.todaySaoPaulo()) : null;
    if (!ultimo || dias < 2) { elemento.hidden = true; return; }

    const saldo = statement.days[statement.days.length - 1];
    elemento.hidden = false;
    elemento.innerHTML =
      `<strong>Nenhuma venda nem empréstimo desde ${BFX.date(ultimo.date)}</strong>, `
      + `${whenPhrase(ultimo.date)}. A página continua consultando o Banco Central `
      + 'a cada minuto; é que não houve leilão de câmbio nesse período.'
      + (saldo
        ? ` O saldo das reservas segue mudando sozinho: o último publicado é de `
          + `${BFX.date(saldo.date)}, ${BFX.usd(saldo.closing_usd)}.`
        : '');
  }

  /** A unidade vive no cabecalho, para a celula poder ser so o numero. */
  function paintUnits(units) {
    const head = document.querySelectorAll('table.simple thead th');
    const text = {
      1: `sai e não volta · US$ ${units.money}`,
      2: `volta na data · US$ ${units.money}`,
      3: `pago em reais · US$ ${units.money}`,
      4: `fim do dia · US$ ${units.balance}`,
      5: `ante a véspera · US$ ${units.change}`
    };
    for (const [index, label] of Object.entries(text)) {
      const small = head[index] && head[index].querySelector('small');
      if (small) small.textContent = label;
    }
  }
  /* ------------------------------------------------------------ ao vivo */

  async function runRefresh(button, { automatic = false, manual = false } = {}) {
    const status = document.getElementById('checked');
    if (auto.running) {
      // Clique durante uma consulta nao morre: entra na fila.
      if (manual) auto.queued = true;
      return;
    }
    auto.running = true;
    let healthy = false;
    paintCountdown();
    try {
      const result = await BFXLive.refresh({
        lastCommunication: live.lastProbed || (recent && recent.last_communication_number) || null,
        auto: automatic
      });
      healthy = result.ok;
      live.lastProbed = result.lastProbed;
      live.at = new Date();
      live.auctions = result.auctions;
      live.scheduled = result.scheduled;

      // A tabela lê os dias do extrato, não do cartão do topo. Sem estender o
      // extrato aqui, o último dia da tabela ficava preso no que a coleta do
      // GitHub gravou por último, mesmo com o saldo novo já publicado.
      estenderExtrato((result.reserves && result.reserves.liquidity) || []);

      // Cada conceito recebe so a propria serie; nunca caixa dentro de liquidez.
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
      if (result.ok) live.okAt = live.at;
      const warn = (result.warnings || []).length
        ? ` · <span class="na">${BFX.escapeHtml(result.warnings.join('; '))}</span>` : '';
      paintStatus(result.ok
        ? (fresh.length ? `<strong>${fresh.length} operação(ões) nova(s) encontrada(s)</strong>` : 'nada de novo') + warn
        : `<span class="na">${BFX.escapeHtml(explain(result.errors))}</span>`);
    } catch (error) {
      paintStatus(`<span class="na">${BFX.escapeHtml(explain([error.message]))}</span>`);
      console.error(error);
    } finally {
      auto.running = false;
      scheduleAuto(healthy);
      paintCountdown();
      if (auto.queued) { auto.queued = false; runRefresh(button, { manual: true }); }
    }
  }

  /** Acrescenta ao extrato os dias que o Banco Central já publicou e a coleta
   * ainda não gravou. Só saldo: operação daquele dia, se houver, chega pelos
   * comunicados e entra pelo mesmo caminho das outras. */
  function estenderExtrato(serie) {
    if (!serie.length || !statement || !statement.days) return;
    const porData = new Map(statement.days.map((d) => [d.date, d]));
    let mudou = false;
    for (const ponto of serie.slice().sort((a, b) => a.date.localeCompare(b.date))) {
      if (porData.has(ponto.date)) continue;
      const anterior = statement.days[statement.days.length - 1];
      if (!anterior || ponto.date <= anterior.date) continue;
      const dia = {
        date: ponto.date,
        concept: 'liquidity',
        opening_date: anterior.date,
        opening_usd: anterior.closing_usd,
        closing_usd: ponto.valueUsd,
        variation_usd: ponto.valueUsd - anterior.closing_usd,
        variation_pct: anterior.closing_usd
          ? ((ponto.valueUsd - anterior.closing_usd) / anterior.closing_usd) * 100
          : null,
        interventions_coverage: 'not_yet_published',
        live: true
      };
      statement.days.push(dia);
      porData.set(dia.date, dia);
      mudou = true;
    }
    return mudou;
  }

  /** O horário da última consulta que deu certo fica sempre na tela: é a
   * prova de que a página está viva. O problema do momento entra depois
   * dele, não no lugar dele. */
  function paintStatus(extra) {
    const element = document.getElementById('checked');
    if (!element) return;
    const base = live.okAt
      ? `Banco Central consultado às ${live.okAt.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`
      : 'consultando o Banco Central pela primeira vez';
    element.innerHTML = `${base}${extra ? ' · ' + extra : ''}`;
  }

  /** Mensagem em portugues de gente, com o proximo passo e sem jargao de
   * subsistema. O texto cru do navegador fica so no console. */
  function explain(errors) {
    const raw = (errors || []).join(' ').toLowerCase();
    const stamp = live.at
      ? ` Os números na tela são os da última consulta que deu certo, às `
        + `${live.at.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo' })}.`
      : ' Os números na tela vêm do arquivo publicado e continuam válidos.';
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return 'Sem internet aqui no seu aparelho. A página tenta de novo sozinha quando a conexão voltar.' + stamp;
    }
    if (/failed to fetch|networkerror|load failed|abort/.test(raw)) {
      return 'Não deu para falar com o site do Banco Central agora. A página tenta de novo em alguns minutos.' + stamp;
    }
    if (/http 5|502|503|504/.test(raw)) {
      return 'O site do Banco Central respondeu com erro. É problema do lado deles e costuma passar sozinho.' + stamp;
    }
    return 'A consulta ao Banco Central não completou agora. A página tenta de novo sozinha.' + stamp;
  }

  function scheduleAuto(healthy) {
    clearTimeout(auto.timer);
    // Recuo suave: um soluço não vira dois minutos de silêncio.
    auto.intervalMs = healthy
      ? AUTO_BASE_MS
      : Math.min(Math.round(auto.intervalMs * 1.5), AUTO_MAX_MS);
    auto.nextAt = Date.now() + auto.intervalMs;
    auto.timer = setTimeout(() => {
      if (document.hidden) { auto.nextAt = null; return; }
      runRefresh(document.getElementById('refresh'), { automatic: true });
    }, auto.intervalMs);
  }

  /** Prova de vida. A crítica pediu menos movimento, mas sem nada correndo
   * na tela não há como saber se a página está viva, que é exatamente a
   * dúvida que ela precisa responder. Fica pequeno e ao lado do horário. */
  function paintCountdown() {
    const element = document.getElementById('next-check');
    if (!element) return;
    if (auto.running) { element.textContent = 'consultando…'; return; }
    if (document.hidden || !auto.nextAt) { element.textContent = 'pausado com a aba escondida'; return; }
    const seconds = Math.max(0, Math.round((auto.nextAt - Date.now()) / 1000));
    element.textContent = `próxima em ${seconds} s`;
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

    // Estado na URL: a pagina inteira existe para ser mandada para alguem.
    const params = new URLSearchParams(window.location.search);
    // `Number(null)` é 0, que aqui significa "toda a série": sem o has() a
    // página abriria em 27 anos sempre que a URL não trouxesse o parâmetro.
    const urlDays = params.has('dias') ? Number(params.get('dias')) : null;
    const urlOnly = params.get('filtro');

    const onlyOps = document.getElementById('only-spending');
    onlyOps.checked = urlOnly === null
      ? BFX.recall('onlySpending', true)
      : urlOnly !== '0';
    const storedDays = Number(BFX.recall('homeDays', 30));
    if (PERIODS.includes(urlDays)) visible = urlDays;
    else if (PERIODS.includes(storedDays)) visible = storedDays;

    function syncUrl() {
      const next = new URLSearchParams();
      next.set('dias', String(visible));
      next.set('filtro', onlyOps.checked ? '1' : '0');
      window.history.replaceState(null, '', `?${next}${window.location.hash}`);
    }

    document.getElementById('day-buttons').addEventListener('click', (event) => {
      const button = event.target.closest('[data-days]');
      if (!button) return;
      visible = Number(button.dataset.days);
      BFX.store('homeDays', visible);
      syncUrl();
      renderTable();
    });
    onlyOps.addEventListener('change', () => {
      BFX.store('onlySpending', onlyOps.checked);
      syncUrl();
      renderTable();
    });
    syncUrl();
    renderTable();

    // O CSV baixa exatamente o que esta na tela, nem mais nem menos.
    document.getElementById('export').addEventListener('click', () => {
      const days = visibleDays();
      BFX.exportCsv('operacoes-do-bc-por-dia.csv', days.slice(), [
        { label: 'dia_do_leilao', value: 'date' },
        { label: 'vendeu_de_vez_usd', value: (d) => (d.sold_usd_cents || 0) / 100 },
        { label: 'dinheiro_sai_em', value: (d) => (d.sold_settles || []).join(' ') },
        { label: 'emprestou_usd', value: (d) => (d.lent_usd_cents || 0) / 100 },
        { label: 'volta_em', value: (d) => [...new Set((d.lent_returns || []).map((l) => l.maturity_date).filter(Boolean))].join(' ') },
        { label: 'swap_nocional_usd', value: (d) => (d.swap_notional_usd_cents || 0) / 100 },
        { label: 'saldo_liquidez_usd', value: 'balance_liquidity_usd' },
        { label: 'saldo_caixa_usd', value: 'balance_cash_usd' },
        { label: 'fonte', value: (d) => (d.provisional ? 'comunicado (provisorio)' : 'arquivo mensal') },
        { label: 'comunicados', value: (d) => (d.communications || []).join(' ') }
      ]);
    });

    const refresh = document.getElementById('refresh');
    refresh.addEventListener('click', () => runRefresh(refresh, { manual: true }));
    runRefresh(refresh);
    auto.ticker = setInterval(paintCountdown, 1000);
    document.addEventListener('visibilitychange', () => {
      // Voltou para a aba: consulta na hora em vez de esperar o relogio.
      if (!document.hidden && (!auto.nextAt || auto.nextAt <= Date.now())) runRefresh(refresh, { automatic: true });
      paintCountdown();
    });

    window.addEventListener('bfx:quote', (event) => paintQuote(event.detail));
    if (BFX.lastQuote()) paintQuote(BFX.lastQuote());
    setInterval(() => { reload().catch(() => {}); }, 10 * 60 * 1000);
  }
  return { init };
})();
