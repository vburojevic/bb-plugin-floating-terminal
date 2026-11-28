// Scrollback search state for the active terminal tab.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { FindOptions, TerminalPump } from "@/lib/pump";

export interface UseTerminalFindOptions {
  activeId: string | null;
  activePump: () => TerminalPump | null;
  pumps: RefObject<Map<string, TerminalPump>>;
}

export function useTerminalFind({
  activeId,
  activePump,
  pumps,
}: UseTerminalFindOptions) {
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findOptions, setFindOptions] = useState<FindOptions>({});
  const [findResults, setFindResults] = useState<{
    index: number;
    count: number;
  } | null>(null);

  const findQueryRef = useRef("");
  findQueryRef.current = findQuery;
  const findOptionsRef = useRef<FindOptions>({});
  findOptionsRef.current = findOptions;

  const openFind = useCallback(() => {
    if (activePump()?.searchAvailable() !== true) return;
    setFindOpen(true);
  }, [activePump]);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    setFindResults(null);
    const pump = activePump();
    pump?.clearSearch();
    pump?.focus();
  }, [activePump]);

  const onFindQueryChange = useCallback(
    (query: string) => {
      setFindQuery(query);
      const pump = activePump();
      if (pump === null) return;
      if (query === "") {
        pump.clearSearch();
        setFindResults(null);
        return;
      }
      pump.findNext(query, findOptionsRef.current, true);
    },
    [activePump],
  );

  const onFindOptionsChange = useCallback(
    (options: FindOptions) => {
      setFindOptions(options);
      const pump = activePump();
      if (pump === null || findQueryRef.current === "") return;
      pump.clearSearch();
      pump.findNext(findQueryRef.current, options, true);
    },
    [activePump],
  );

  const onFindNext = useCallback(() => {
    activePump()?.findNext(findQueryRef.current, findOptionsRef.current);
  }, [activePump]);

  const onFindPrevious = useCallback(() => {
    activePump()?.findPrevious(findQueryRef.current, findOptionsRef.current);
  }, [activePump]);

  const onSearchResults = useCallback(
    (_terminalId: string, results: { index: number; count: number } | null) => {
      setFindResults(results);
    },
    [],
  );

  // A search belongs to the buffer it ran in; switching tabs closes it rather
  // than replaying a stale query over a different shell.
  const lastActiveRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = lastActiveRef.current;
    lastActiveRef.current = activeId;
    if (previous !== null && previous !== activeId) {
      pumps.current.get(previous)?.clearSearch();
      setFindOpen(false);
      setFindResults(null);
    }
  }, [activeId, pumps]);

  return {
    findOpen,
    findQuery,
    findOptions,
    findResults,
    openFind,
    closeFind,
    onFindQueryChange,
    onFindOptionsChange,
    onFindNext,
    onFindPrevious,
    onSearchResults,
  };
}
