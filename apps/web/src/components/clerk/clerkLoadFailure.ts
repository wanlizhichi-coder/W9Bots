import { useClerk } from "@clerk/react";

let registeredRetryHandler: (() => boolean) | null = null;

export function registerClerkRetryHandler(handler: (() => boolean) | null): () => void {
  registeredRetryHandler = handler;
  return () => {
    if (registeredRetryHandler === handler) {
      registeredRetryHandler = null;
    }
  };
}

export function useClerkLoadFailed() {
  return useClerk().status === "error";
}

export function retryClerkLoad() {
  if (registeredRetryHandler?.()) {
    return;
  }
  // Browser Clerk caches its failed script load for the life of the page and
  // never retries, so a reload is the fallback recovery when no in-place handler exists.
  window.location.reload();
}
