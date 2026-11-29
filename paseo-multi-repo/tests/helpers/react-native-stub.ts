interface GlobalWithTestEnv {
  __PASEO_TEST_PLATFORM_OS__?: "web" | "ios" | "android";
  __PASEO_TEST_OPENED_URLS__?: string[];
}

export const Platform = {
  get OS(): "web" | "ios" | "android" {
    return (globalThis as GlobalWithTestEnv).__PASEO_TEST_PLATFORM_OS__ ?? "web";
  },
};

export const Linking = {
  async openURL(url: string): Promise<void> {
    (globalThis as GlobalWithTestEnv).__PASEO_TEST_OPENED_URLS__?.push(url);
  },
};
