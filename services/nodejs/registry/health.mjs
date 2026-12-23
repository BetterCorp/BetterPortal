// Both the BSB catalog and the BetterPortal contract registry must be ready.
await Promise.all([3210, 3211].map(async port => {
  const response = await fetch("http://127.0.0.1:" + port + "/health", {
    signal: AbortSignal.timeout(4000), redirect: "error"
  });
  if (response.status !== 200) throw new Error("Unhealthy registry on port " + port);
  const body = await response.json();
  if (port === 3210 ? body.status !== "ok" : body.ok !== true) {
    throw new Error("Unexpected registry response on port " + port);
  }
}));
