import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import CDP from "chrome-remote-interface";
import fs from "fs";
import path from "path";

// ========== CDP Connection Manager ==========
let cdpClient = null;

const CDP_PORT = parseInt(process.env.TV_CDP_PORT || "9222");

async function getClient() {
  if (cdpClient) {
    try {
      // Test if connection is still alive
      await cdpClient.Runtime.evaluate({ expression: "1+1" });
      return cdpClient;
    } catch {
      cdpClient = null;
    }
  }
  // Find the TradingView chart tab (not internal pages)
  const targets = await CDP.List({ port: CDP_PORT });
  const chartTarget = targets.find(
    (t) => t.type === "page" && t.url.includes("tradingview.com/chart")
  );
  if (chartTarget) {
    cdpClient = await CDP({ port: CDP_PORT, target: chartTarget });
  } else {
    cdpClient = await CDP({ port: CDP_PORT });
  }
  await cdpClient.Runtime.enable();
  await cdpClient.Page.enable();
  return cdpClient;
}

async function evalJS(expression) {
  const client = await getClient();
  const { result, exceptionDetails } = await client.Runtime.evaluate({
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (exceptionDetails) {
    throw new Error(
      exceptionDetails.exception?.description || "JS evaluation error"
    );
  }
  return result.value;
}

// ========== MCP Server ==========
const server = new McpServer({
  name: "tradingview-mcp",
  version: "1.0.0",
});

// ---------- Tool: connection test ----------
server.tool("tv_ping", "测试与 TradingView Desktop 的 CDP 连接是否正常", {}, async () => {
  try {
    const client = await getClient();
    const title = await evalJS("document.title");
    return {
      content: [
        {
          type: "text",
          text: `连接成功! TradingView Desktop 标题: "${title}"  CDP端口: ${CDP_PORT}`,
        },
      ],
    };
  } catch (e) {
    return {
      content: [
        {
          type: "text",
          text: `连接失败: ${e.message}\n\n请确保 TradingView Desktop 以调试模式启动:\n  TradingView.exe --remote-debugging-port=${CDP_PORT}`,
        },
      ],
      isError: true,
    };
  }
});

// ---------- Tool: get chart state ----------
server.tool(
  "tv_get_chart_state",
  "读取 TradingView 当前图表状态：品种、周期、指标等",
  {},
  async () => {
    try {
      const state = await evalJS(`
        (function() {
          try {
            // Try to get chart widget info via TradingView's internal API
            const widget = window.TradingViewApi || window.tvWidget;

            // Method 1: Try activeChart API
            if (widget && widget.activeChart) {
              const chart = widget.activeChart();
              return JSON.stringify({
                symbol: chart.symbol ? chart.symbol() : 'N/A',
                resolution: chart.resolution ? chart.resolution() : 'N/A',
                chartType: chart.chartType ? chart.chartType() : 'N/A',
              });
            }

            // Method 2: Scrape from DOM
            const symbolEl = document.querySelector('[data-name="legend-source-title"] span, .chart-markup-table .pane .legendMainSourceTitle, [class*="symbolTitle"], [class*="title-"] [class*="text-"]');
            const resolutionEl = document.querySelector('[id*="header-toolbar-intervals"] button[class*="isActive"], [class*="resolution"][class*="selected"], button[aria-checked="true"][data-value]');

            // Try extracting from page title
            const title = document.title;
            const titleMatch = title.match(/^(.+?)\\s*[—·\\-]\\s*TradingView/);

            // Get all study/indicator names from legend
            const legendItems = document.querySelectorAll('[data-name="legend-source-title"], [class*="legendTitle"]');
            const studies = [...legendItems].map(el => el.textContent.trim()).filter(Boolean);

            return JSON.stringify({
              symbol: symbolEl ? symbolEl.textContent.trim() : (titleMatch ? titleMatch[1] : title),
              resolution: resolutionEl ? (resolutionEl.dataset.value || resolutionEl.textContent.trim()) : 'unknown',
              studies: studies,
              pageTitle: title,
              source: 'DOM scraping'
            });
          } catch(e) {
            return JSON.stringify({error: e.message});
          }
        })()
      `);
      return {
        content: [{ type: "text", text: `图表状态:\n${state}` }],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `读取图表状态失败: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// ---------- Tool: get OHLCV data ----------
server.tool(
  "tv_get_ohlcv",
  "提取当前图表的 K 线 OHLCV 数据（最近 N 根 K 线）",
  {
    bars: z
      .number()
      .optional()
      .default(50)
      .describe("要获取的 K 线数量，默认 50"),
  },
  async ({ bars }) => {
    try {
      const data = await evalJS(`
        (function() {
          try {
            // Method 1: Via TradingView widget API
            const widget = window.TradingViewApi || window.tvWidget;
            if (widget && widget.activeChart) {
              const chart = widget.activeChart();
              // Try to export data
              if (chart.exportData) {
                return new Promise(resolve => {
                  chart.exportData({
                    includeTime: true,
                    includedStudies: [],
                  }).then(data => {
                    const rows = data.data.slice(-${bars});
                    resolve(JSON.stringify({
                      symbol: chart.symbol(),
                      resolution: chart.resolution(),
                      columns: data.schema,
                      data: rows,
                      count: rows.length,
                      source: 'widget API'
                    }));
                  }).catch(e => resolve(JSON.stringify({error: e.message, source: 'widget API failed'})));
                });
              }
            }

            // Method 2: Try accessing internal series data
            const frames = document.querySelectorAll('iframe');

            // Method 3: Extract from visible chart via console
            // TradingView stores data in _seriesSource
            const chartEl = document.querySelector('.chart-markup-table');
            if (chartEl) {
              // Try to find React fiber or internal data
              const key = Object.keys(chartEl).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'));
              if (key) {
                return JSON.stringify({
                  message: '检测到 React 组件，但直接提取 OHLCV 需要通过 exportData API',
                  suggestion: '请使用 tv_screenshot 截图后让 Claude 分析图表',
                  source: 'React detection'
                });
              }
            }

            return JSON.stringify({
              message: '无法直接获取 OHLCV 数据 - TradingView Desktop 可能未暴露 widget API',
              suggestion: '建议：1) 使用 tv_screenshot 截图分析 2) 使用 tv_execute_hotkey 导出数据',
              source: 'fallback'
            });
          } catch(e) {
            return JSON.stringify({error: e.message});
          }
        })()
      `);
      return {
        content: [{ type: "text", text: `OHLCV 数据:\n${data}` }],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `获取 OHLCV 失败: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// ---------- Tool: screenshot ----------
server.tool(
  "tv_screenshot",
  "截取 TradingView 当前图表截图，保存为 PNG",
  {
    filename: z
      .string()
      .optional()
      .default("tv_chart.png")
      .describe("截图保存文件名"),
  },
  async ({ filename }) => {
    try {
      const client = await getClient();
      const { data } = await client.Page.captureScreenshot({ format: "png" });
      const savePath = path.resolve(
        process.env.TV_SCREENSHOT_DIR || ".",
        filename
      );
      fs.writeFileSync(savePath, Buffer.from(data, "base64"));
      return {
        content: [
          { type: "text", text: `截图已保存: ${savePath}` },
          { type: "image", data, mimeType: "image/png" },
        ],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `截图失败: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// ---------- Tool: switch symbol ----------
server.tool(
  "tv_switch_symbol",
  "切换 TradingView 图表的品种/股票代码",
  {
    symbol: z.string().describe("品种代码，如 AAPL, BTCUSD, NVDA 等"),
  },
  async ({ symbol }) => {
    try {
      const result = await evalJS(`
        (function() {
          try {
            const widget = window.TradingViewApi || window.tvWidget;
            if (widget && widget.activeChart) {
              widget.activeChart().setSymbol('${symbol}');
              return 'Symbol switched via API';
            }

            // Fallback: use keyboard shortcut to open symbol search
            // Simulate typing in the symbol search
            const searchInput = document.querySelector('[data-role="search"], input[class*="search"]');
            if (searchInput) {
              searchInput.focus();
              searchInput.value = '${symbol}';
              searchInput.dispatchEvent(new Event('input', {bubbles: true}));
              return 'Symbol typed in search box';
            }

            return 'Could not find symbol input - try manual switch';
          } catch(e) {
            return 'Error: ' + e.message;
          }
        })()
      `);
      return {
        content: [
          { type: "text", text: `切换品种到 ${symbol}: ${result}` },
        ],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `切换品种失败: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// ---------- Tool: switch timeframe ----------
server.tool(
  "tv_switch_timeframe",
  "切换 TradingView 图表周期（如 1D, 4H, 1W 等）",
  {
    resolution: z
      .string()
      .describe(
        "周期代码: 1/3/5/15/30/60/120/240/D/W/M (分钟或 D=日/W=周/M=月)"
      ),
  },
  async ({ resolution }) => {
    try {
      const result = await evalJS(`
        (function() {
          try {
            const widget = window.TradingViewApi || window.tvWidget;
            if (widget && widget.activeChart) {
              widget.activeChart().setResolution('${resolution}');
              return 'Resolution switched via API';
            }
            return 'Widget API not available, try keyboard shortcut';
          } catch(e) {
            return 'Error: ' + e.message;
          }
        })()
      `);
      return {
        content: [
          { type: "text", text: `切换周期到 ${resolution}: ${result}` },
        ],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `切换周期失败: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// ---------- Tool: execute keyboard shortcut ----------
server.tool(
  "tv_hotkey",
  "在 TradingView 中执行键盘快捷键（如打开品种搜索、切换全屏等）",
  {
    key: z
      .string()
      .describe(
        "快捷键，如: Enter, Escape, Alt+S (品种搜索), Alt+G (go to date)"
      ),
  },
  async ({ key }) => {
    try {
      const client = await getClient();
      // Parse key combination
      const parts = key.split("+").map((k) => k.trim());
      const modifiers = [];
      let mainKey = parts[parts.length - 1];

      for (let i = 0; i < parts.length - 1; i++) {
        const mod = parts[i].toLowerCase();
        if (mod === "alt") modifiers.push("Alt");
        if (mod === "ctrl") modifiers.push("Control");
        if (mod === "shift") modifiers.push("Shift");
      }

      // Map common key names
      const keyMap = {
        enter: "Enter",
        escape: "Escape",
        tab: "Tab",
        space: " ",
        backspace: "Backspace",
        delete: "Delete",
      };
      mainKey = keyMap[mainKey.toLowerCase()] || mainKey;

      const keyEvent = {
        type: "keyDown",
        key: mainKey,
        modifiers: modifiers.reduce((acc, m) => {
          if (m === "Alt") return acc | 1;
          if (m === "Control") return acc | 2;
          if (m === "Shift") return acc | 8;
          return acc;
        }, 0),
      };

      await client.Input.dispatchKeyEvent({ ...keyEvent, type: "keyDown" });
      await client.Input.dispatchKeyEvent({ ...keyEvent, type: "keyUp" });

      return {
        content: [{ type: "text", text: `已发送快捷键: ${key}` }],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `快捷键执行失败: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// ---------- Tool: Pine Script helper ----------
server.tool(
  "tv_open_pine_editor",
  "打开 TradingView 的 Pine Script 编辑器",
  {},
  async () => {
    try {
      const result = await evalJS(`
        (function() {
          // Try clicking Pine Editor tab
          const tabs = document.querySelectorAll('[data-name="pine-editor"], [class*="pineEditor"], button');
          for (const tab of tabs) {
            if (tab.textContent && tab.textContent.includes('Pine')) {
              tab.click();
              return 'Pine Editor tab clicked';
            }
          }
          // Try keyboard shortcut
          return 'Pine Editor tab not found in DOM - try Alt+P or look for it in bottom panel';
        })()
      `);
      return {
        content: [{ type: "text", text: `Pine Editor: ${result}` }],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `打开 Pine Editor 失败: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// ---------- Tool: inject Pine Script code ----------
server.tool(
  "tv_set_pine_script",
  "将 Pine Script 代码写入 TradingView 的 Pine 编辑器",
  {
    code: z.string().describe("Pine Script 代码"),
  },
  async ({ code }) => {
    try {
      const escapedCode = code.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$/g, "\\$");
      const result = await evalJS(`
        (function() {
          // Find Pine Editor's Monaco/CodeMirror editor
          const editors = document.querySelectorAll('.monaco-editor, .CodeMirror, [class*="pine-editor"] textarea');

          // Try Monaco editor approach
          const monacoEl = document.querySelector('.monaco-editor');
          if (monacoEl) {
            // Access Monaco model
            const models = window.monaco?.editor?.getModels?.();
            if (models && models.length > 0) {
              models[0].setValue(\`${escapedCode}\`);
              return 'Code set via Monaco API';
            }
          }

          // Try CodeMirror
          const cmEl = document.querySelector('.CodeMirror');
          if (cmEl && cmEl.CodeMirror) {
            cmEl.CodeMirror.setValue(\`${escapedCode}\`);
            return 'Code set via CodeMirror API';
          }

          // Fallback: try textarea
          const textarea = document.querySelector('[class*="pine"] textarea, .tv-script-editor textarea');
          if (textarea) {
            textarea.value = \`${escapedCode}\`;
            textarea.dispatchEvent(new Event('input', {bubbles: true}));
            return 'Code set via textarea';
          }

          return 'Pine editor not found - please open Pine Editor first (tv_open_pine_editor)';
        })()
      `);
      return {
        content: [
          {
            type: "text",
            text: `Pine Script 代码已写入: ${result}\n\n代码长度: ${code.length} 字符`,
          },
        ],
      };
    } catch (e) {
      return {
        content: [
          { type: "text", text: `写入 Pine Script 失败: ${e.message}` },
        ],
        isError: true,
      };
    }
  }
);

// ---------- Tool: batch review (复盘) ----------
server.tool(
  "tv_review",
  "半自动复盘：对指定品种列表逐一截图并收集图表状态，用于批量复盘分析",
  {
    symbols: z
      .array(z.string())
      .describe("要复盘的品种列表，如 ['AAPL', 'NVDA', 'TSLA']"),
    resolution: z
      .string()
      .optional()
      .default("D")
      .describe("复盘使用的周期，默认日线"),
    output_dir: z
      .string()
      .optional()
      .default("./review")
      .describe("截图保存目录"),
  },
  async ({ symbols, resolution, output_dir }) => {
    try {
      const outDir = path.resolve(output_dir);
      if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
      }

      const results = [];
      const client = await getClient();

      for (const symbol of symbols) {
        // Switch symbol
        await evalJS(`
          (function() {
            const widget = window.TradingViewApi || window.tvWidget;
            if (widget && widget.activeChart) {
              widget.activeChart().setSymbol('${symbol}');
              widget.activeChart().setResolution('${resolution}');
            }
          })()
        `);

        // Wait for chart to load
        await new Promise((r) => setTimeout(r, 3000));

        // Take screenshot
        const { data } = await client.Page.captureScreenshot({
          format: "png",
        });
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        const fname = `${symbol}_${resolution}_${ts}.png`;
        const fpath = path.join(outDir, fname);
        fs.writeFileSync(fpath, Buffer.from(data, "base64"));

        // Get chart state
        const state = await evalJS(`
          (function() {
            const title = document.title;
            return title;
          })()
        `);

        results.push({
          symbol,
          resolution,
          screenshot: fpath,
          title: state,
        });
      }

      const summary = results
        .map(
          (r) =>
            `${r.symbol} (${r.resolution}): ${r.screenshot}`
        )
        .join("\n");

      return {
        content: [
          {
            type: "text",
            text: `复盘完成! 共 ${results.length} 个品种:\n\n${summary}\n\n截图保存在: ${outDir}\n\n请让 Claude 逐一分析这些截图进行复盘。`,
          },
        ],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `复盘流程失败: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// ---------- Tool: evaluate custom JS ----------
server.tool(
  "tv_eval",
  "在 TradingView 页面中执行自定义 JavaScript（高级用法）",
  {
    code: z.string().describe("要执行的 JavaScript 代码"),
  },
  async ({ code }) => {
    try {
      const result = await evalJS(code);
      return {
        content: [
          {
            type: "text",
            text: `执行结果:\n${typeof result === "object" ? JSON.stringify(result, null, 2) : String(result)}`,
          },
        ],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `执行失败: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// ========== Start Server ==========
const transport = new StdioServerTransport();
await server.connect(transport);
