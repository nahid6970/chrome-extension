(() => {
  if (window.__STYLEAGENT_CONTENT_LOADED__) {
    return;
  }
  window.__STYLEAGENT_CONTENT_LOADED__ = true;

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "BASE"]);
  const KEEP_ATTRS = [
    "id", "class", "role", "type", "name", "value", "placeholder",
    "href", "src", "alt", "title", "for", "disabled", "checked",
    "data-testid", "data-test", "data-cy"
  ];

  const DEFAULT_STYLE_PROPS = [
    "display", "position", "top", "right", "bottom", "left", "zIndex",
    "width", "height", "minWidth", "maxWidth", "minHeight", "maxHeight",
    "marginTop", "marginRight", "marginBottom", "marginLeft",
    "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "boxSizing", "flexDirection", "justifyContent", "alignItems", "gap",
    "gridTemplateColumns", "fontFamily", "fontSize", "fontWeight", "lineHeight",
    "letterSpacing", "textAlign", "color", "backgroundColor", "backgroundImage",
    "borderTopWidth", "borderTopStyle", "borderTopColor", "borderRadius",
    "boxShadow", "opacity", "overflow", "cursor"
  ];

  let highlightContainer = null;
  let highlightTimer = null;
  let pickerActive = false;
  let pickerOverlay = null;
  let pickerBox = null;
  let pickerTooltip = null;
  let lastHovered = null;

  function safeSendMessage(msg) {
    try {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id) {
        chrome.runtime.sendMessage(msg, () => {
          void chrome.runtime.lastError;
        });
      }
    } catch {
      // Orphaned content script after extension reload.
    }
  }

  function truncate(str, max = 120) {
    if (!str) return "";
    const clean = String(str).replace(/\s+/g, " ").trim();
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
  }

  function escapeIdent(value) {
    try {
      if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
        return CSS.escape(value);
      }
    } catch {
      // Fallback below.
    }
    return String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
  }

  function isUniqueSelector(selector) {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch {
      return false;
    }
  }

  function buildSelector(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = el.tagName.toLowerCase();
    if (tag === "html" || tag === "body") return tag;

    if (el.id) {
      const idSel = `#${escapeIdent(el.id)}`;
      if (isUniqueSelector(idSel)) return idSel;
    }

    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test");
    if (testId) {
      const attrSel = `${tag}[data-testid="${testId.replace(/"/g, '\\"')}"]`;
      if (isUniqueSelector(attrSel)) return attrSel;
    }

    const parts = [];
    let current = el;
    let depth = 0;

    while (current && current.nodeType === Node.ELEMENT_NODE && depth < 5) {
      const curTag = current.tagName.toLowerCase();
      if (curTag === "html" || curTag === "body") {
        parts.unshift(curTag);
        break;
      }
      if (current.id) {
        const idSel = `#${escapeIdent(current.id)}`;
        parts.unshift(idSel);
        if (isUniqueSelector(parts.join(" > "))) break;
        break;
      }

      let segment = curTag;
      if (current.classList && current.classList.length > 0) {
        const classes = Array.from(current.classList)
          .filter((c) => c.length > 0 && c.length < 36 && !/^(is-|has-|active|hover|focus)/.test(c))
          .slice(0, 2);
        if (classes.length > 0) {
          segment += classes.map((c) => `.${escapeIdent(c)}`).join("");
        }
      }

      const parent = current.parentElement;
      if (parent) {
        const sameTagSiblings = Array.from(parent.children).filter(
          (child) => child.tagName === current.tagName
        );
        if (sameTagSiblings.length > 1) {
          const index = sameTagSiblings.indexOf(current) + 1;
          segment += `:nth-of-type(${index})`;
        }
      }

      parts.unshift(segment);
      const candidate = parts.join(" > ");
      if (isUniqueSelector(candidate)) {
        return candidate;
      }
      current = parent;
      depth += 1;
    }

    return parts.join(" > ");
  }

  function extractStyles(el, properties) {
    const cs = window.getComputedStyle(el);
    const props = Array.isArray(properties) && properties.length > 0
      ? properties
      : DEFAULT_STYLE_PROPS;
    const out = {};
    for (const prop of props) {
      if (prop.includes("-")) {
        out[prop] = cs.getPropertyValue(prop);
      } else {
        out[prop] = cs[prop] !== undefined ? cs[prop] : cs.getPropertyValue(prop);
      }
    }
    return out;
  }

  function rectInfo(el) {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.x),
      y: Math.round(r.y),
      width: Math.round(r.width),
      height: Math.round(r.height)
    };
  }

  function sanitizeAttrValue(name, value) {
    if (!value) return "";
    if ((name === "src" || name === "href") && value.startsWith("data:")) {
      return "[data-url]";
    }
    return truncate(value, name === "class" ? 160 : 120);
  }

  function getDirectText(el) {
    const pieces = [];
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const t = child.textContent.replace(/\s+/g, " ").trim();
        if (t) pieces.push(t);
      }
    }
    return truncate(pieces.join(" "), 120);
  }

  function serializeSimplified(el, depth, opts, state) {
    if (state.length >= opts.maxLength) {
      state.truncated = true;
      return "";
    }
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = el.tagName;
    if (SKIP_TAGS.has(tag)) return "";
    if (el.hasAttribute("data-styleagent-ui")) return "";

    const tagLower = tag.toLowerCase();
    const indent = "  ".repeat(depth);
    const attrs = [];

    for (const attr of KEEP_ATTRS) {
      if (attr === "class" && !opts.includeClasses) continue;
      if (el.hasAttribute(attr)) {
        const val = sanitizeAttrValue(attr, el.getAttribute(attr));
        if (val !== "") {
          attrs.push(`${attr}="${val.replace(/"/g, "&quot;")}"`);
        } else if (attr === "disabled" || attr === "checked") {
          attrs.push(attr);
        }
      }
    }
    for (const a of el.attributes) {
      if (a.name.startsWith("aria-") && a.value) {
        attrs.push(`${a.name}="${truncate(a.value, 80).replace(/"/g, "&quot;")}"`);
      }
    }

    if (opts.includeRects) {
      const r = rectInfo(el);
      if (r.width > 0 || r.height > 0) {
        attrs.push(`data-rect="${r.x},${r.y},${r.width}x${r.height}"`);
      }
    }

    if (opts.includeStyles) {
      const cs = window.getComputedStyle(el);
      attrs.push(`data-style="d:${cs.display};c:${cs.color};bg:${cs.backgroundColor};fs:${cs.fontSize}"`);
    }

    const attrStr = attrs.length ? ` ${attrs.join(" ")}` : "";

    if (tag === "SVG") {
      const line = `${indent}<svg${attrStr}>[svg]</svg>\n`;
      state.length += line.length;
      return line;
    }

    const directText = getDirectText(el);
    const elementChildren = Array.from(el.children).filter(
      (c) => !SKIP_TAGS.has(c.tagName) && !c.hasAttribute("data-styleagent-ui")
    );

    if (elementChildren.length === 0) {
      const line = directText
        ? `${indent}<${tagLower}${attrStr}>${directText}</${tagLower}>\n`
        : `${indent}<${tagLower}${attrStr} />\n`;
      state.length += line.length;
      return line;
    }

    if (depth >= opts.maxDepth) {
      const line = `${indent}<${tagLower}${attrStr}>${directText ? `${directText} ` : ""}[...${elementChildren.length} children]</${tagLower}>\n`;
      state.length += line.length;
      return line;
    }

    let out = `${indent}<${tagLower}${attrStr}>\n`;
    state.length += out.length;
    if (directText) {
      const tLine = `${indent}  "${directText}"\n`;
      out += tLine;
      state.length += tLine.length;
    }

    for (const child of elementChildren) {
      if (state.length >= opts.maxLength) {
        state.truncated = true;
        out += `${indent}  <!-- truncated -->\n`;
        break;
      }
      out += serializeSimplified(child, depth + 1, opts, state);
    }

    out += `${indent}</${tagLower}>\n`;
    state.length += tagLower.length + indent.length + 4;
    return out;
  }

  function serializeTree(el, depth, opts, state) {
    if (state.nodes >= 1500) {
      state.truncated = true;
      return null;
    }
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return null;
    if (SKIP_TAGS.has(el.tagName) || el.hasAttribute("data-styleagent-ui")) return null;

    state.nodes += 1;
    const node = {
      tag: el.tagName.toLowerCase()
    };
    if (el.id) node.id = el.id;
    if (opts.includeClasses && el.classList.length > 0) {
      node.classes = Array.from(el.classList).slice(0, 8);
    }
    const role = el.getAttribute("role");
    if (role) node.role = role;
    const text = getDirectText(el);
    if (text) node.text = text;
    if (opts.includeRects) node.rect = rectInfo(el);
    if (opts.includeStyles) {
      node.styles = extractStyles(el, [
        "display", "color", "backgroundColor", "fontSize", "fontWeight", "padding", "margin"
      ]);
    }
    const children = Array.from(el.children).filter(
      (c) => !SKIP_TAGS.has(c.tagName) && !c.hasAttribute("data-styleagent-ui")
    );
    if (children.length > 0) {
      if (depth >= opts.maxDepth) {
        node.childCount = children.length;
      } else {
        const list = [];
        for (const c of children) {
          const item = serializeTree(c, depth + 1, opts, state);
          if (item) list.push(item);
          if (state.truncated) break;
        }
        if (list.length) node.children = list;
      }
    }
    return node;
  }

  function getPageInfo() {
    const iconEl = document.querySelector('link[rel*="icon"]');
    return {
      url: location.href,
      host: location.host,
      origin: location.origin,
      pathname: location.pathname,
      title: document.title,
      lang: document.documentElement?.lang || "",
      charset: document.characterSet || "",
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight
      },
      scroll: {
        x: Math.round(window.scrollX),
        y: Math.round(window.scrollY)
      },
      document: {
        width: document.documentElement?.scrollWidth || 0,
        height: document.documentElement?.scrollHeight || 0
      },
      devicePixelRatio: window.devicePixelRatio || 1,
      prefersDark: window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)").matches : false,
      bodyBg: document.body ? window.getComputedStyle(document.body).backgroundColor : "",
      bodyColor: document.body ? window.getComputedStyle(document.body).color : "",
      bodyFont: document.body ? window.getComputedStyle(document.body).fontFamily : "",
      favicon: iconEl ? iconEl.href : ""
    };
  }

  function getDom(params = {}) {
    const mode = params.mode || "simplified";
    const selector = params.selector || "body";
    const root = document.querySelector(selector) || document.documentElement;
    if (!root) {
      throw new Error(`Selector not found: ${selector}`);
    }
    const maxLength = Math.min(200000, Math.max(1000, Number(params.maxLength) || 40000));
    const maxDepth = Math.min(15, Math.max(1, Number(params.maxDepth) || 6));

    if (mode === "html") {
      const raw = root.outerHTML || "";
      const truncated = raw.length > maxLength;
      return {
        mode: "html",
        selector,
        truncated,
        totalLength: raw.length,
        content: truncated ? raw.slice(0, maxLength) : raw
      };
    }

    if (mode === "tree") {
      const state = { nodes: 0, truncated: false };
      const tree = serializeTree(
        root,
        0,
        {
          maxDepth,
          includeClasses: params.includeClasses !== false,
          includeStyles: Boolean(params.includeStyles),
          includeRects: Boolean(params.includeRects)
        },
        state
      );
      return {
        mode: "tree",
        selector,
        truncated: state.truncated,
        nodeCount: state.nodes,
        tree
      };
    }

    const state = { length: 0, truncated: false };
    const content = serializeSimplified(
      root,
      0,
      {
        maxDepth,
        maxLength,
        includeClasses: params.includeClasses !== false,
        includeStyles: Boolean(params.includeStyles),
        includeRects: Boolean(params.includeRects)
      },
      state
    );
    return {
      mode: "simplified",
      selector,
      truncated: state.truncated,
      content
    };
  }

  function getStyles(params = {}) {
    const selector = params.selector;
    if (!selector) {
      throw new Error("Missing required parameter: selector");
    }
    const limit = Math.min(30, Math.max(1, Number(params.limit) || 15));
    const matches = document.querySelectorAll(selector);
    const elements = [];
    const count = Math.min(matches.length, limit);
    for (let i = 0; i < count; i += 1) {
      const el = matches[i];
      elements.push({
        index: i,
        selector: buildSelector(el),
        tag: el.tagName.toLowerCase(),
        id: el.id || "",
        classes: Array.from(el.classList || []),
        text: truncate(el.textContent || "", 120),
        rect: rectInfo(el),
        computed: extractStyles(el, params.properties)
      });
    }
    return {
      selector,
      totalMatches: matches.length,
      returned: elements.length,
      elements
    };
  }

  function clearHighlight() {
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    if (highlightContainer) {
      highlightContainer.remove();
      highlightContainer = null;
    }
  }

  function highlightSelector(selector, durationMs = 2500) {
    if (!selector) throw new Error("Missing selector");
    clearHighlight();
    const matches = Array.from(document.querySelectorAll(selector)).slice(0, 20);
    if (matches.length === 0) {
      return { matched: 0 };
    }

    const container = document.createElement("div");
    container.setAttribute("data-styleagent-ui", "highlight");
    Object.assign(container.style, {
      position: "fixed",
      inset: "0",
      pointerEvents: "none",
      zIndex: "2147483646"
    });

    for (const el of matches) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const box = document.createElement("div");
      Object.assign(box.style, {
        position: "fixed",
        left: `${r.left}px`,
        top: `${r.top}px`,
        width: `${r.width}px`,
        height: `${r.height}px`,
        border: "2px solid #6366f1",
        background: "rgba(99, 102, 241, 0.16)",
        borderRadius: "4px",
        boxSizing: "border-box"
      });
      const label = document.createElement("div");
      label.textContent = `${el.tagName.toLowerCase()} ${Math.round(r.width)}×${Math.round(r.height)}`;
      Object.assign(label.style, {
        position: "fixed",
        left: `${Math.max(4, r.left)}px`,
        top: `${Math.max(4, r.top - 22)}px`,
        background: "#4f46e5",
        color: "#ffffff",
        fontSize: "11px",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        padding: "2px 6px",
        borderRadius: "4px",
        whiteSpace: "nowrap"
      });
      container.appendChild(box);
      container.appendChild(label);
    }

    document.documentElement.appendChild(container);
    highlightContainer = container;
    highlightTimer = setTimeout(clearHighlight, Math.min(15000, Math.max(300, durationMs)));
    return { matched: matches.length };
  }

  function inspectPoint(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el) {
      return { found: false };
    }
    return {
      found: true,
      element: {
        selector: buildSelector(el),
        tag: el.tagName.toLowerCase(),
        id: el.id || "",
        classes: Array.from(el.classList || []),
        text: truncate(el.textContent || "", 120),
        rect: rectInfo(el),
        computed: extractStyles(el)
      }
    };
  }

  function updatePickerVisual(el) {
    if (!el || !pickerBox || !pickerTooltip) return;
    const r = el.getBoundingClientRect();
    pickerBox.style.left = `${r.left}px`;
    pickerBox.style.top = `${r.top}px`;
    pickerBox.style.width = `${r.width}px`;
    pickerBox.style.height = `${r.height}px`;
    pickerBox.style.display = "block";

    const sel = buildSelector(el);
    const cs = window.getComputedStyle(el);
    pickerTooltip.textContent = `${sel}  (${Math.round(r.width)}×${Math.round(r.height)} | ${cs.fontSize})`;
    const topPos = r.top > 34 ? r.top - 30 : Math.min(window.innerHeight - 30, r.bottom + 8);
    pickerTooltip.style.left = `${Math.min(window.innerWidth - 260, Math.max(8, r.left))}px`;
    pickerTooltip.style.top = `${Math.max(8, topPos)}px`;
    pickerTooltip.style.display = "block";
  }

  function onPickerMove(e) {
    if (!pickerActive) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el || el.hasAttribute("data-styleagent-ui")) return;
    lastHovered = el;
    updatePickerVisual(el);
  }

  function onPickerClick(e) {
    if (!pickerActive) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const target = lastHovered || document.elementFromPoint(e.clientX, e.clientY);
    stopPicker();
    if (!target || target.hasAttribute("data-styleagent-ui")) return;

    const selector = buildSelector(target);
    const data = {
      selector,
      tag: target.tagName.toLowerCase(),
      id: target.id || "",
      classes: Array.from(target.classList || []),
      text: truncate(target.textContent || "", 120),
      rect: rectInfo(target),
      computed: extractStyles(target, [
        "display", "color", "backgroundColor", "fontFamily", "fontSize",
        "fontWeight", "lineHeight", "padding", "margin", "borderRadius", "border"
      ]),
      url: location.href
    };

    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(selector).catch(() => {});
      }
    } catch {
      // Clipboard may require focus/permission.
    }

    highlightSelector(selector, 1200);
    safeSendMessage({ type: "elementPicked", data });
  }

  function onPickerKeyDown(e) {
    if (!pickerActive) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      stopPicker();
    }
  }

  function stopPicker() {
    if (!pickerActive) return;
    pickerActive = false;
    lastHovered = null;
    document.removeEventListener("mousemove", onPickerMove, true);
    document.removeEventListener("click", onPickerClick, true);
    document.removeEventListener("keydown", onPickerKeyDown, true);
    if (pickerOverlay) {
      pickerOverlay.remove();
      pickerOverlay = null;
      pickerBox = null;
      pickerTooltip = null;
    }
  }

  function startPicker() {
    stopPicker();
    pickerActive = true;

    pickerOverlay = document.createElement("div");
    pickerOverlay.setAttribute("data-styleagent-ui", "picker");
    Object.assign(pickerOverlay.style, {
      position: "fixed",
      inset: "0",
      pointerEvents: "none",
      zIndex: "2147483647"
    });

    pickerBox = document.createElement("div");
    Object.assign(pickerBox.style, {
      position: "fixed",
      display: "none",
      border: "2px solid #22d3ee",
      background: "rgba(34, 211, 238, 0.14)",
      borderRadius: "4px",
      boxSizing: "border-box"
    });

    pickerTooltip = document.createElement("div");
    Object.assign(pickerTooltip.style, {
      position: "fixed",
      display: "none",
      maxWidth: "420px",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      background: "#0f172a",
      color: "#e2e8f0",
      border: "1px solid #22d3ee",
      fontSize: "11px",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      padding: "4px 8px",
      borderRadius: "6px",
      boxShadow: "0 6px 20px rgba(0, 0, 0, 0.4)"
    });

    const banner = document.createElement("div");
    banner.textContent = "StyleAgent Picker — Click any element to inspect & send to agent (Esc to cancel)";
    Object.assign(banner.style, {
      position: "fixed",
      top: "10px",
      left: "50%",
      transform: "translateX(-50%)",
      background: "#0f172a",
      color: "#f8fafc",
      border: "1px solid #6366f1",
      fontSize: "12px",
      fontFamily: "system-ui, -apple-system, sans-serif",
      padding: "6px 14px",
      borderRadius: "999px",
      boxShadow: "0 6px 24px rgba(0, 0, 0, 0.45)"
    });

    pickerOverlay.appendChild(pickerBox);
    pickerOverlay.appendChild(pickerTooltip);
    pickerOverlay.appendChild(banner);
    document.documentElement.appendChild(pickerOverlay);

    document.addEventListener("mousemove", onPickerMove, true);
    document.addEventListener("click", onPickerClick, true);
    document.addEventListener("keydown", onPickerKeyDown, true);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    try {
      switch (message.action) {
        case "ping":
          sendResponse({ ok: true, url: location.href, host: location.host });
          break;
        case "getPageInfo":
          sendResponse({ ok: true, data: getPageInfo() });
          break;
        case "getDom":
          sendResponse({ ok: true, data: getDom(message.params) });
          break;
        case "getStyles":
          sendResponse({ ok: true, data: getStyles(message.params) });
          break;
        case "highlight":
          sendResponse({
            ok: true,
            data: highlightSelector(message.params?.selector, message.params?.durationMs)
          });
          break;
        case "inspectPoint":
          sendResponse({
            ok: true,
            data: inspectPoint(message.params?.x, message.params?.y)
          });
          break;
        case "startPicker":
          startPicker();
          sendResponse({ ok: true });
          break;
        case "stopPicker":
          stopPicker();
          sendResponse({ ok: true });
          break;
        default:
          sendResponse({ ok: false, error: `Unknown content action: ${message.action}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
    return false;
  });

  // Notify background early to reduce flash of unstyled content.
  safeSendMessage({ type: "pageReady", url: location.href });
})();