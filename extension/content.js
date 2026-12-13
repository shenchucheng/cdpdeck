// CDPDeck v2 — visual indicator for AI-controlled tabs (closed Shadow DOM, fixed label)
(() => {
  const HOST_ID = "__agy_bridge_indicator_host__";
  const COLOR_MAP = {
    blue: "#3b82f6",
    purple: "#a855f7",
    cyan: "#06b6d4",
    green: "#10b981",
    pink: "#ec4899",
    orange: "#f97316",
    yellow: "#eab308",
    red: "#ef4444",
    grey: "#64748b"
  };

  const shadows = new WeakMap();

  function removeIndicator() {
    const el = document.getElementById(HOST_ID);
    if (el) el.remove();
  }

  function renderIndicator({ active, color }) {
    if (!active) {
      removeIndicator();
      return;
    }
    const accent = Object.hasOwn(COLOR_MAP, color) ? COLOR_MAP[color] : COLOR_MAP.blue;
    let host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement("div");
      host.id = HOST_ID;
      host.style.cssText =
        "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
      document.documentElement.appendChild(host);
    }

    let shadow = shadows.get(host);
    if (!shadow) {
      shadow = host.attachShadow({ mode: "closed" });
      shadows.set(host, shadow);
    }

    while (shadow.firstChild) {
      shadow.removeChild(shadow.firstChild);
    }

    const style = document.createElement("style");
    style.textContent = `
      .frame {
        position: fixed;
        inset: 0;
        pointer-events: none;
        box-shadow: inset 0 0 0 3px ${accent}, inset 0 0 18px ${accent}55;
        transition: opacity 0.2s ease;
      }
      .pill {
        position: fixed;
        top: 10px;
        right: 12px;
        pointer-events: none;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 4px 10px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.86);
        color: #f8fafc;
        font: 600 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        border: 1px solid ${accent}aa;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
        backdrop-filter: blur(8px);
      }
      .dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: ${accent};
        box-shadow: 0 0 8px ${accent};
      }
    `;

    const frame = document.createElement("div");
    frame.className = "frame";

    const pill = document.createElement("div");
    pill.className = "pill";

    const dot = document.createElement("span");
    dot.className = "dot";

    const text = document.createElement("span");
    text.textContent = "AI 控制中";

    pill.append(dot, text);
    shadow.append(style, frame, pill);
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "AGY_INDICATOR") {
      renderIndicator(msg);
    }
  });
})();
