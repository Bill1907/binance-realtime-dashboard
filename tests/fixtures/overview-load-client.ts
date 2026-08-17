import { parentPort, workerData } from "node:worker_threads";

import { createTrailingRefreshCoordinator } from "../../src/shared/refresh-coordinator";

type SingleBurst = { mode?: "single"; url: string; requests: number };
type RapidBurst = {
  mode: "rapid";
  url: string;
  clients: number;
  notifications: number;
};

type FetchResult = {
  status: number;
  elapsed: number;
  body: unknown;
};

async function fetchOverview(url: string): Promise<FetchResult> {
  const requestStarted = performance.now();
  const response = await fetch(url);
  const body = await response.json();
  return {
    status: response.status,
    elapsed: performance.now() - requestStarted,
    body,
  };
}

const input = workerData as SingleBurst | RapidBurst;
const started = performance.now();

if (input.mode === "rapid") {
  const histories: FetchResult[][] = Array.from(
    { length: input.clients },
    () => [],
  );
  const coordinators = histories.map((history) =>
    createTrailingRefreshCoordinator(async () => {
      history.push(await fetchOverview(input.url));
    }),
  );

  const scheduleStarted = performance.now();
  const requests = coordinators.flatMap((coordinator) =>
    Array.from({ length: input.notifications }, () => coordinator.request()),
  );
  const scheduledIn = performance.now() - scheduleStarted;
  await Promise.all(requests);
  parentPort?.postMessage({
    mode: "rapid",
    elapsed: performance.now() - started,
    scheduledIn,
    histories,
  });
} else {
  const results = await Promise.all(
    Array.from({ length: input.requests }, () => fetchOverview(input.url)),
  );
  parentPort?.postMessage({
    mode: "single",
    elapsed: performance.now() - started,
    results,
  });
}
