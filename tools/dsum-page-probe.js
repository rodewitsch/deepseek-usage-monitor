// Debug page (not shipped): open platform.deepseek.com/usage, press F12 and
// paste this into the page's own DevTools console. It prints exactly what the
// extension scraper reads from the DOM — the card rows, the parsed amounts and
// the token counts — so a wrong figure can be traced to the parser instead of
// being guessed at.
//
// Copy the printed block back into the chat.
(function () {
  const MONEY = /^\s*([$¥€])\s?([\d\s,]+(?:\.\d+)?)\s*$/;
  const CURRENCY = /^[A-Z]{3}$/;
  const COUNT = /^\s*\d{1,3}(?:[,\s]\d{3})+\s*$/;

  const lines = (document.body?.innerText || '')
    .split('\n')
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter(Boolean);

  const moneyLines = [];
  const countLines = [];
  lines.forEach((line, index) => {
    if (MONEY.test(line)) moneyLines.push({ index, line, before: lines.slice(Math.max(0, index - 3), index) });
    if (COUNT.test(line)) countLines.push({ index, line, before: lines.slice(Math.max(0, index - 3), index) });
  });

  // Labels that start with "cost" / "token" — the ones the parser keys on.
  const labelLines = lines
    .map((line, index) => ({ index, line }))
    .filter(({ line }) => /cost|expense|token|request|balance|today/i.test(line));

  const currencyLabels = lines.filter((line) => CURRENCY.test(line));

  console.log('%c[DeepSeek] page probe', 'font-weight:bold;color:#4d6bfe');
  console.log(
    JSON.stringify(
      {
        url: location.href,
        timeFilter: (document.querySelector('[class*=time], [class*=Time]')?.innerText || '').slice(0, 80),
        labelLines,
        moneyLines,
        countLines,
        currencyLabels,
        // The first 80 lines in order — the parser scans linearly, this is the
        // ground truth for the label → value lookahead.
        head: lines.slice(0, 80),
      },
      null,
      1,
    ),
  );
  console.log('%cCopy the block above', 'color:#067647');
})();
