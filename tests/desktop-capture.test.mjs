import test from "node:test";
import assert from "node:assert/strict";
import { captureRequested, createDesktopCapture, screenshotCommand } from "../backend/desktop-capture.mjs";

test("a request for a named window cannot resolve to capturing the primary desktop", () => {
  assert.deepEqual(screenshotCommand("请截一下 Autoloop 窗口"), { target: "window", window: "Autoloop" });
  assert.deepEqual(screenshotCommand("截窗口 2"), { index: 2 });
  assert.deepEqual(screenshotCommand("帮我截主屏"), { target: "screen" });
  assert.deepEqual(screenshotCommand("帮我截一下屏发给我"), { target: "screen" });
  assert.equal(screenshotCommand("帮我截一下 Autoloop 截图"), null);
  assert.equal(screenshotCommand("截全屏上的一个弹窗"), null);
  assert.equal(captureRequested("截图工具怎么用"), false);
});

test("window capture rechecks the selected window and primary screen capture honors display ID", async () => {
  const picture = bytes => ({ isEmpty: () => false, toJPEG: () => Buffer.from(bytes) });
  let windows = [
    { id: "window:1:0", name: "Autoloop", thumbnail: picture("target") },
    { id: "window:2:0", name: "Autoloop Settings", thumbnail: picture("other") },
  ];
  const capturer = createDesktopCapture({
    desktopCapturer: { getSources: async ({ types }) => types[0] === "window" ? windows : [
      { display_id: "2", thumbnail: picture("second") },
      { display_id: "1", thumbnail: picture("primary") },
    ] },
    screen: { getPrimaryDisplay: () => ({ id: 1 }) },
  });
  const [selection] = await capturer.windows("Autoloop");
  assert.deepEqual(selection, { id: "window:1:0", name: "Autoloop" });
  assert.equal((await capturer.window(selection)).toString(), "target");
  windows = [{ ...windows[0], name: "Renamed" }];
  await assert.rejects(capturer.window(selection), /无法截图/);
  assert.equal((await capturer.primary()).toString(), "primary");
});
