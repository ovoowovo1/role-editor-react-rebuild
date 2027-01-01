import { useEffect, useMemo, useState } from 'react';
import type { PartOption } from '../../types/role';
import { buildSourceTitleItems, optionTitle, sortTitles } from './autoCreatePanelUtils';

export function useAutoCreateSourceFilter(decoOptions: PartOption[], onSelectionChange: () => void) {
  const [sourceTitleSearch, setSourceTitleSearch] = useState('');
  const [excludedSourceTitles, setExcludedSourceTitles] = useState<string[]>([]);

  const sourceTitleItems = useMemo(() => buildSourceTitleItems(decoOptions), [decoOptions]);
  const availableTitleSet = useMemo(() => new Set(sourceTitleItems.map(item => item.title)), [sourceTitleItems]);

  useEffect(() => {
    setExcludedSourceTitles(current => {
      const next = current.filter(title => availableTitleSet.has(title));
      return next.length === current.length ? current : next;
    });
  }, [availableTitleSet]);

  const excludedTitleSet = useMemo(() => new Set(excludedSourceTitles), [excludedSourceTitles]);

  const filteredDecoOptions = useMemo(() => {
    if (excludedTitleSet.size === 0) return decoOptions;
    return decoOptions.filter(option => !excludedTitleSet.has(optionTitle(option)));
  }, [decoOptions, excludedTitleSet]);

  const visibleSourceTitleItems = useMemo(() => {
    const query = sourceTitleSearch.trim().toLocaleLowerCase();
    if (!query) return sourceTitleItems;
    return sourceTitleItems.filter(item => item.title.toLocaleLowerCase().includes(query));
  }, [sourceTitleItems, sourceTitleSearch]);

  const usedTitleCount = Math.max(0, sourceTitleItems.length - excludedTitleSet.size);

  const toggleSourceTitle = (title: string, useTitle: boolean) => {
    setExcludedSourceTitles(current => {
      const next = new Set(current);
      if (useTitle) next.delete(title);
      else next.add(title);
      return Array.from(next).sort(sortTitles);
    });
    onSelectionChange();
  };

  const includeAllSourceTitles = () => {
    setExcludedSourceTitles([]);
    onSelectionChange();
  };

  const includeVisibleSourceTitles = () => {
    const visible = new Set(visibleSourceTitleItems.map(item => item.title));
    setExcludedSourceTitles(current => current.filter(title => !visible.has(title)));
    onSelectionChange();
  };

  const excludeVisibleSourceTitles = () => {
    if (visibleSourceTitleItems.length === 0) return;
    setExcludedSourceTitles(current => {
      const next = new Set(current);
      for (const item of visibleSourceTitleItems) next.add(item.title);
      return Array.from(next).sort(sortTitles);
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
