export type RefreshCoordinator = {
  request: () => Promise<void>;
  isActive: () => boolean;
};

export function createTrailingRefreshCoordinator(
  run: () => Promise<void>,
): RefreshCoordinator {
  let active: Promise<void> | null = null;
  let trailing = false;

  const request = (): Promise<void> => {
    if (active) {
      trailing = true;
      return active;
    }

    const execute = async () => {
      do {
        trailing = false;
        await run();
      } while (trailing);
    };

    active = execute().finally(() => {
      active = null;
    });
    return active;
  };

  return {
    request,
    isActive: () => active !== null,
  };
}
