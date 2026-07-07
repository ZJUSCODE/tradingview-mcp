import CDP from "chrome-remote-interface";
import fs from "fs";

const CDP_PORT = 9222;
const INTERVAL_SEC = parseInt(process.env.INTERVAL || "60");
const SYMBOL = process.env.SYMBOL || "HKIT";

async function getChartTarget() {
  const targets = await CDP.List({ port: CDP_PORT });
  return targets.find(
    (t) => t.type === "page" && t.url.includes("tradingview.com/chart")
  );
}

async function monitor() {
  const target = await getChartTarget();
  if (!target) {
    console.log("[ERROR] TradingView chart tab not found");
    process.exit(1);
  }

  const client = await CDP({ port: CDP_PORT, target });
  await client.Runtime.enable();
  await client.Page.enable();

  async function evalJS(expr) {
    const { result, exceptionDetails } = await client.Runtime.evaluate({
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description);
    return result.value;
  }

  console.log(`[MONITOR] Watching ${SYMBOL} every ${INTERVAL_SEC}s...`);
  console.log(`[MONITOR] Started at ${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`);
  console.log("---");

  let prevPrice = null;
  let sessionHigh = -Infinity;
  let sessionLow = Infinity;
  let alerts = [];

  async function tick() {
    try {
      const stateStr = await evalJS(`
        (function() {
          var c = window.TradingViewApi.activeChart();
          return JSON.stringify({
            symbol: c.symbol(),
            resolution: c.resolution(),
            chartType: c.chartType()
          });
        })()
      `);
      const state = JSON.parse(stateStr);

      // Read price from DOM - legend area
      const priceStr = await evalJS(`
        (function() {
          // Try to read from header bar OHLCV
          var el = document.querySelector('[class*="valuesAdditionalWrapper"]');
          if (el) return el.textContent;
          // fallback: page title
          return document.title;
        })()
      `);

      // Read OHLCV from the legend
      const ohlcv = await evalJS(`
        (function() {
          try {
            var c = window.TradingViewApi.activeChart();
            var s = c.symbol();
            // Try getting last bar info from the legend text
            var legends = document.querySelectorAll('[data-name="legend-source-item"]');
            var texts = [];
            legends.forEach(function(l) { texts.push(l.textContent); });
            return JSON.stringify({symbol: s, legendTexts: texts.slice(0, 3)});
          } catch(e) {
            return JSON.stringify({error: e.message});
          }
        })()
      `);

      // Get bid/ask from DOM
      const bidAsk = await evalJS(`
        (function() {
          var els = document.querySelectorAll('[class*="price"]');
          var prices = [];
          els.forEach(function(e) {
            var t = e.textContent.trim();
            if (t.match(/^\\d+\\.\\d+$/) && parseFloat(t) > 0 && parseFloat(t) < 100) {
              prices.push(parseFloat(t));
            }
          });
          // Unique and sorted
          prices = [...new Set(prices)].sort(function(a,b){return a-b});
          return JSON.stringify(prices.slice(0, 10));
        })()
      `);

      const now = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
      const prices = JSON.parse(bidAsk);

      // Extract current price from title
      const titlePrice = await evalJS("document.title");

      // Get the OHLCV header values
      const headerOHLCV = await evalJS(`
        (function() {
          var header = document.querySelector('.chart-markup-table');
          if (!header) return 'N/A';
          // Try to get from the top-level header
          var allText = document.querySelector('[class*="headerRow"]');
          if (allText) return allText.textContent;
          return 'N/A';
        })()
      `);

      // Take screenshot
      const { data } = await client.Page.captureScreenshot({ format: "png" });
      const fname = "monitor_latest.png";
      fs.writeFileSync(fname, Buffer.from(data, "base64"));

      // Parse any price we can find
      let currentPrice = null;
      if (prices.length > 0) {
        // Find the most likely "last price" - usually the one closest to bid/ask midpoint
        currentPrice = prices.find(p => p > 0.01 && p < 1) || prices[0];
      }

      let changeStr = "";
      if (prevPrice && currentPrice) {
        const change = ((currentPrice - prevPrice) / prevPrice * 100).toFixed(2);
        const arrow = change > 0 ? "↑" : change < 0 ? "↓" : "→";
        changeStr = ` ${arrow} ${change > 0 ? "+" : ""}${change}%`;
      }

      if (currentPrice) {
        if (currentPrice > sessionHigh) sessionHigh = currentPrice;
        if (currentPrice < sessionLow) sessionLow = currentPrice;
        prevPrice = currentPrice;
      }

      console.log(`[${now}] ${state.symbol} | Prices detected: ${prices.join(", ")}${changeStr} | High: ${sessionHigh === -Infinity ? "N/A" : sessionHigh} Low: ${sessionLow === Infinity ? "N/A" : sessionLow} | Screenshot: ${fname}`);

    } catch (e) {
      console.log(`[ERROR] ${e.message}`);
    }
  }

  // First tick immediately
  await tick();

  // Then every INTERVAL_SEC
  setInterval(tick, INTERVAL_SEC * 1000);
}

monitor().catch((e) => {
  console.error("[FATAL]", e.message);
  process.exit(1);
});
