// Isolated HTTP fixture. Never shares the checkout, tenant data or credentials.
import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { chromium } from "@playwright/test";
import { loadEmbeddedAsset } from "../src/plugins/service-betterportal-theme-embedded/assets.js";

const runs = Number(process.argv[2] || 30);
const hosts = new Set<ReturnType<typeof createServer>>();
async function host(callback: RequestListener) {
  const server = createServer(callback);
  hosts.add(server);
  server.listen(0, "127.0.0.1");
  await once(server,"listening");
  return "http://127.0.0.1:" + (server.address() as {port:number}).port;
}
const assets = new Map<string,{body:Buffer; type:string}>();
for (const name of ["embed.js","website.js","controls.js","website.css"]) {
  const file = (await loadEmbeddedAsset(name))!;
  assets.set(name,{body:gzipSync(file.body),type:file.contentType});
}
const browser = await chromium.launch();
try {
  const app = await host((req,res) => {
    res.setHeader("Content-Type","text/html");
    res.setHeader("Cache-Control","no-store");
    res.end('<!doctype html><meta name="referrer" content="no-referrer">' +
      (req.url?.includes("hint") ? '<link rel="preload" as="fetch" crossorigin="anonymous" href="' + theme + '/.well-known/bp/embed/v1">' : "") +
      '<script defer src="' + theme + '/embed.js"></script><div data-bp-embed></div>');
  });
  const cors = {"Access-Control-Allow-Origin":app, "Access-Control-Allow-Headers":"Authorization","Access-Control-Allow-Methods":"GET,OPTIONS", "Access-Control-Max-Age":"600"};
  const service = await host((req,res) => {
    if (req.method === "OPTIONS") return res.writeHead(204,cors).end();
    setTimeout(() => res.writeHead(200,{...cors,"Content-Type":"text/html","Cache-Control":"no-store"}).end(
      '<h1>Summary</h1><a class="btn btn-primary" href="/next">Continue</a>'),100);
  });
  const routes = ["/","/next",...Array.from({length:98},(_,i) => "/item/"+i)].map((path,i) => ({
    id:"route-"+i, href:path, viewId:"page"+i, kind:"page", serviceId:"content", servicePath:path, serviceBaseUrl:service,methods:["GET"]
  }));
  const theme = await host((req,res) => {
    if (req.method === "OPTIONS") return res.writeHead(204,cors).end();
    const file = assets.get(req.url!.split("?")[0].split("/").pop()!);
    if (file) return res.writeHead(200,{...cors,"Content-Type":file.type,"Content-Encoding":"gzip","Cache-Control":"public,max-age=300"}).end(file.body);
    const data = gzipSync(JSON.stringify({version:1,appId:"app",tenantId:"tenant",authServiceId:"auth",routes,
      authenticated:!!req.headers.authorization}));
    setTimeout(() => res.writeHead(200,{...cors,"Content-Type":"application/json","Content-Encoding":"gzip","Cache-Control":"private,no-store"}).end(data),100);
  });
  for (const [latency, mbps] of [[60,10],[150,1.6]]) {
    for (const mode of ["basic","hints","authenticated"]) {
      const cold:number[] = [], warm:number[] = [];
      for (let i=0;i<runs;i++) {
        const context = await browser.newContext();
        const page = await context.newPage();
        const network = await context.newCDPSession(page);
        await network.send("Network.enable");
        await network.send("Network.emulateNetworkConditions",{offline:false,latency,downloadThroughput:mbps*125000,uploadThroughput:mbps*125000});
        await network.send("Emulation.setCPUThrottlingRate",{rate:4});
        await page.addInitScript(signed => {
          if (signed) localStorage.setItem("bp.headers:tenant:app",JSON.stringify({authorization:{value:"Bearer example",owner:"auth"}}));
          document.addEventListener("bp:embed-ready", () => requestAnimationFrame(() => requestAnimationFrame(() => {
            (window as any).ready = performance.now();
          })),true);
        },mode === "authenticated");
        for (const sample of [cold,warm]) {
          await page.goto(app + (mode === "hints" ? "/?hint" : "/"));
          await page.waitForFunction(() => (window as any).ready,undefined,{timeout:10000});
          sample.push(await page.evaluate(() => (window as any).ready));
          await page.locator("a").click({timeout:3000});
          await page.waitForURL(app+"/next",{timeout:3000});
        }
        await context.close();
      }
      const p75 = (data:number[]) => Math.round(data.sort((a,b) => a-b)[Math.ceil(data.length*.75)-1]);
      console.log({runs,latency,mbps,mode,cold:p75(cold),warm:p75(warm)});
    }
  }
} finally {
  for (const server of hosts) server.close();
  await browser.close();
}
