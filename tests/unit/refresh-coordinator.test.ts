import { describe, expect, test } from "bun:test";

import { createTrailingRefreshCoordinator } from "../../src/shared/refresh-coordinator";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("createTrailingRefreshCoordinator", () => {
  test("collapses a notification burst into one active and one trailing run", async () => {
    const runs: Array<ReturnType<typeof deferred>> = [];
    const coordinator = createTrailingRefreshCoordinator(() => {
      const next = deferred();
      runs.push(next);
      return next.promise;
    });

    const requests = Array.from({ length: 10 }, () => coordinator.request());
    expect(runs).toHaveLength(1);
    expect(coordinator.isActive()).toBeTrue();

    runs[0]!.resolve();
    await Bun.sleep(0);
    expect(runs).toHaveLength(2);

    runs[1]!.resolve();
    await Promise.all(requests);
    expect(coordinator.isActive()).toBeFalse();
  });

  test("bounds a 100-client ten-notification burst to 200 runs", async () => {
    const runs: Array<ReturnType<typeof deferred>> = [];
    const coordinators = Array.from({ length: 100 }, () =>
      createTrailingRefreshCoordinator(() => {
        const next = deferred();
        runs.push(next);
        return next.promise;
      }),
    );

    const requests = coordinators.flatMap((coordinator) =>
      Array.from({ length: 10 }, () => coordinator.request()),
    );
    expect(runs).toHaveLength(100);

    for (const run of runs.slice(0, 100)) run.resolve();
    await Bun.sleep(0);
    expect(runs).toHaveLength(200);

    for (const run of runs.slice(100)) run.resolve();
    await Promise.all(requests);
    expect(coordinators.every((coordinator) => !coordinator.isActive())).toBeTrue();
  });

  test("starts a fresh run after the previous burst completes", async () => {
    let runs = 0;
    const coordinator = createTrailingRefreshCoordinator(async () => {
      runs += 1;
    });

    await coordinator.request();
    await coordinator.request();
    expect(runs).toBe(2);
  });
});
