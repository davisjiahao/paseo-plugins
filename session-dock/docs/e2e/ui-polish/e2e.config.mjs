import { web } from "@e2e-dev/web";

export default {
  tests: "ui-polish.e2e.mjs",
  targets: [{
    name: "session-dock-chrome",
    engine: web({ connect: { cdpEndpoint: () => process.env.QA_CDP_URL }, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 }),
    app: { url: process.env.QA_HTTP_URL, environment: "test" },
  }],
  workers: 1,
  retries: 0,
  trace: "retain-on-failure",
  reporters: ["list"],
};
