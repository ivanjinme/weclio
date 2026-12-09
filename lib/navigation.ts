import { useEffect, useMemo, useState } from "react";

// Desktop 与 Web 共用浏览器 history，不依赖页面宿主。

function currentLocation(): { pathname: string; search: string } {
  return { pathname: window.location.pathname, search: window.location.search };
}

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export interface AppRouter {
  push: (href: string) => void;
  replace: (href: string) => void;
}

export function useRouter(): AppRouter {
  return useMemo(() => ({
    push(href: string) {
      if (href === `${currentLocation().pathname}${currentLocation().search}`) return;
      window.history.pushState(null, "", href);
      notify();
    },
    replace(href: string) {
      window.history.replaceState(null, "", href);
      notify();
    },
  }), []);
}

export function useSearchParams(): URLSearchParams {
  const [params, setParams] = useState(() => new URLSearchParams(currentLocation().search));

  useEffect(() => {
    const update = () => setParams(new URLSearchParams(currentLocation().search));
    listeners.add(update);
    window.addEventListener("popstate", update);
    return () => {
      listeners.delete(update);
      window.removeEventListener("popstate", update);
    };
  }, []);

  return params;
}
