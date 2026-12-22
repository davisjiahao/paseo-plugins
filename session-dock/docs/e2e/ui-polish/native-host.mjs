import { createElement } from "react";

// React Native 宿主原语适配为 DOM，真实 React Hooks 和插件卡片仍在 Chromium 中执行。
export function View(props) {
  const { style, ...rest } = props;
  return createElement("div", { ...rest, style: { display: "flex", ...style } });
}
export const ScrollView = View;
export const Text = View;
export const Pressable = View;
