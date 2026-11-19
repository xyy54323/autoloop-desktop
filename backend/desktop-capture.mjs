const limit = { width: 1920, height: 1440 };
const withoutThumbnail = { width: 0, height: 0 };
const primaryCommand = /^(?:截(?:图|屏)|截(?:图(?:一下)?|取|一下|一张|个)?\s*(?:当前\s*)?(?:主屏(?:幕)?|整个屏幕|全屏|桌面|屏幕|屏)(?:的?截图|画面)?)(?:\s*[，,]?\s*发给我)?$/u;
const captureIntent = /^(?:截(?:图(?:$|\s|\d|发给我)|屏|一张|个|一下|取|主屏|窗口|第\s*\d|\s+.{1,120}窗口|\s*Autoloop\s*(?:的)?当前页面)|给\S.{0,120}截图(?:\s*发给我)?$)/iu;

function commandText(text) {
  return text.trim().replace(/[。！!？?]+$/u, "")
    .replace(/^(?:(?:请|帮我|麻烦|能否|能不能|给我|再|现在)\s*)*/u, "");
}

export function captureRequested(text) {
  const message = commandText(text);
  return primaryCommand.test(message) || captureIntent.test(message);
}

export function screenshotCommand(text) {
  const message = commandText(text);
  if (primaryCommand.test(message)) return { target: "screen" };
  if (!captureIntent.test(message)) return null;
  const pick = message.match(/截(?:图|窗口|第)\s*(\d{1,2})(?:\s*(?:号|个窗口))?$/u);
  if (pick) return { index: Number(pick[1]) };
  if (/^截(?:取|一下)?\s*Autoloop\s*(?:的)?当前页面(?:\s*发给我)?$/iu.test(message))
    return { target: "page" };
  if (/^截(?:一张|个)?图\s*(?:给我看看|看看|给我看)\s*(?:桌面|主屏(?:幕)?)$/u.test(message))
    return { target: "screen" };
  const window = message.match(/截(?:取|一下|一张|个)?\s*(.+?)\s*窗口(?:的?截图|发给我)?$/u)?.[1]?.replace(/^["“'「]|["”'」]$/g, "").trim();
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
