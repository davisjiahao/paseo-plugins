import { createElement } from "react";

// 仅替代宿主导出的图标与未进入的设置/时间线表面。
export const Icon = () => createElement("span", { "aria-hidden": true }, "⑂");
export const useToast = () => ({
  show() {},
  error(message) { window.qaErrors.push(String(message)); },
});
export const useSettings = () => undefined;
export const useAgent = () => undefined;
export const usePaseo = () => undefined;
export const Loading = () => null;
export const ScrollView = () => null;
export const SettingsAction = () => null;
export const SettingsCard = () => null;
export const SettingsInput = () => null;
export const SettingsRow = () => null;
export const SettingsSection = () => null;
export const SettingsSelect = () => null;
export const SettingsSwitch = () => null;
