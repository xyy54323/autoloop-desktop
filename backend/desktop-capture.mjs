const limit = { width: 1920, height: 1440 };
const withoutThumbnail = { width: 0, height: 0 };
const primaryCommand = /^(?:截(?:图|屏)|截(?:图(?:一下)?|取|一下|下|一张|个)?\s*(?:当前\s*)?(?:主屏(?:幕)?|整个屏幕|全屏|桌面|屏幕|屏)(?:的?截图|画面)?)$/u;
const captureIntent = /^截(?:图(?:$|\s|\d)|屏|一张|个|一下|下|取|主屏|窗口|第\s*\d)/u;
const captureVerb = /^截(?:图(?:一下)?|取|一下|下|一张|个)?\s*/u;
const windowSuffix = /\s*(?:的\s*)?(?:应用(?:程序)?(?:\s*(?:的\s*)?窗口)?|窗口)(?:\s*的?截图)?$/u;

function commandText(text) {
  return text.trim().replace(/[。！!？?]+$/u, "")
    .replace(/^(?:(?:请|帮我|麻烦|能否|能不能|给我|再|现在)\s*)*/u, "")
    .replace(/\s*(?:[，,]\s*)?发给我$/u, "").trim();
}

export function captureRequested(text) {
  return Boolean(screenshotCommand(text)) || captureIntent.test(commandText(text));
}

export function screenshotCommand(text) {
  const message = commandText(text);
  if (primaryCommand.test(message)) return { target: "screen" };
  const pick = message.match(/^截(?:一下|下)?(?:图|窗口|第)\s*(\d{1,2})(?:\s*(?:号|个窗口))?$/u);
  if (pick) return { index: Number(pick[1]) };
  const subject = message.replace(captureVerb, "");
  if (subject !== message && /^Autoloop\s*(?:的\s*)?当前页面$/iu.test(subject))
    return { target: "page" };
  if (/^截(?:一张|个)?图\s*(?:给我看看|看看|给我看)\s*(?:桌面|主屏(?:幕)?)$/u.test(message))
    return { target: "screen" };
  const given = message.match(/^给\s*(.{1,120}?)\s*截(?:图|个图|一张图|一下)$/u)?.[1];
  if (given && /(?:新增|添加|增加|实现|支持|加上|项目加|功能|能力)$/u.test(given)) return null;
  if (subject === message && !given) return null;
  const target = given || subject;
  const name = target.replace(windowSuffix, "");
  if (!given && name === target && !/^Autoloop$/iu.test(name)) return null;
  const window = name.trim().replace(/^["“'「]|["”'」]$/gu, "").trim();
  if (/^Autoloop$/iu.test(window)) return { target: "page" };
  return window ? { target: "window", window } : null;
}

export function createDesktopCapture({ desktopCapturer, screen }) {
  async function sources(type, thumbnailSize) {
    return desktopCapturer.getSources({ types: [type], thumbnailSize, fetchWindowIcons: false });
  }
  function picture(source) {
    if (!source || source.thumbnail.isEmpty()) throw new Error("窗口或屏幕当前无法截图，请确认电脑已解锁、窗口仍打开。");
    return source.thumbnail.toJPEG(90);
  }
  return {
    async windows(query) {
      const names = (await sources("window", withoutThumbnail))
        .filter(source => source.name.trim())
        .map(({ id, name }) => ({ id, name }));
      const term = query.trim().toLowerCase();
      if (!term) return names.slice(0, 8);
      const exact = names.filter(item => item.name.toLowerCase() === term);
      return (exact.length ? exact : names.filter(item => item.name.toLowerCase().includes(term))).slice(0, 8);
    },
    async window({ id, name }) {
      return picture((await sources("window", limit)).find(source => source.id === id && source.name === name));
    },
    async primary() {
      const displays = await sources("screen", limit);
      const id = String(screen.getPrimaryDisplay().id);
      return picture(displays.find(source => source.display_id === id) ?? (displays.length === 1 ? displays[0] : null));
    },
  };
}
