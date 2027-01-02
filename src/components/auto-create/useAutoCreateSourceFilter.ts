import { useEffect, useMemo, useState } from 'react';
import type { PartOption } from '../../types/role';
import { buildSourceTitleItems, optionTitle } from './autoCreatePanelUtils';

const EMPTY_TITLE_SET: ReadonlySet<string> = new Set();

export function useAutoCreateSourceFilter(decoOptions: PartOption[], onSelectionChange: () => void) {
  const [sourceTitleSearch, setSourceTitleSearch] = useState('');
  const [excludedTitleSet, setExcludedTitleSet] = useState<ReadonlySet<string>>(EMPTY_TITLE_SET);

  const sourceTitleItems = useMemo(() => buildSourceTitleItems(decoOptions), [decoOptions]);

  useEffect(() => {
    const available = new Set(sourceTitleItems.map(item => item.title));
    setExcludedTitleSet(current => {
      if (current.size === 0) return current;
      let changed = false;
      const next = new Set<string>();
      for (const title of current) {
        if (available.has(title)) next.add(title);
        else changed = true;
      }
      return changed ? next : current;
    });
  }, [sourceTitleItems]);

  const filteredDecoOptions = useMemo(() => {
    if (excludedTitleSet.size === 0) return decoOptions;
    return decoOptions.filter(option => !excludedTitleSet.has(optionTitle(option)));
  }, [decoOptions, excludedTitleSet]);

  const query = sourceTitleSearch.trim().toLocaleLowerCase();
  const visibleSourceTitleItems = query ? sourceTitleItems.filter(item => item.title.toLocaleLowerCase().includes(query)) : sourceTitleItems;
  const usedTitleCount = Math.max(0, sourceTitleItems.length - excludedTitleSet.size);

  const toggleSourceTitle = (title: string, useTitle: boolean) => {
    setExcludedTitleSet(current => {
      const next = new Set(current);
      if (useTitle) next.delete(title);
      else next.add(title);
      return next;
    });
    onSelectionChange();
  };

  const includeAllSourceTitles = () => {
    setExcludedTitleSet(EMPTY_TITLE_SET);
    onSelectionChange();
  };

  const includeVisibleSourceTitles = () => {
    const visible = new Set(visibleSourceTitleItems.map(item => item.title));
    setExcludedTitleSet(current => {
      const next = new Set<string>();
      for (const title of current) {
        if (!visible.has(title)) next.add(title);
      }
      return next;
    });
    onSelectionChange();
  };

  const excludeVisibleSourceTitles = () => {
    if (visibleSourceTitleItems.length === 0) return;
    setExcludedTitleSet(current => {
      const next = new Set(current);
      for (const item of visibleSourceTitleItems) next.add(item.title);
      return next;
    });
    onSelectionChange();
  };

  return {
    sourceTitleSearch,
    setSourceTitleSearch,
    sourceTitleItems,
    visibleSourceTitleItems,
    excludedTitleSet,
    filteredDecoOptions,
    usedTitleCount,
    toggleSourceTitle,
    useAllSourceTitles: includeAllSourceTitles,
    useVisibleSourceTitles: includeVisibleSourceTitles,
    excludeVisibleSourceTitles
  };
}
