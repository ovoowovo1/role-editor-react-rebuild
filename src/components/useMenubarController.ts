import { type FocusEvent as ReactFocusEvent, type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState } from 'react';
import { useCommittedRef } from '../hooks/useCommittedRef';

function getEnabledMenuItems(dropdown: HTMLDivElement | null): HTMLButtonElement[] {
  if (!dropdown) return [];
  return Array.from(dropdown.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
}

export function useMenubarController<MenuId extends string>(menuOrder: readonly MenuId[]) {
  const [openMenu, setOpenMenu] = useState<MenuId | null>(null);
  const openMenuRef = useCommittedRef<MenuId | null>(openMenu);
  const menubarRef = useRef<HTMLDivElement | null>(null);
  const triggerRefs = useRef<Partial<Record<MenuId, HTMLButtonElement | null>>>({});
  const dropdownRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!openMenu) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (menubarRef.current && event.target instanceof Node && !menubarRef.current.contains(event.target)) {
        setOpenMenu(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        const trigger = triggerRefs.current[openMenu];
        setOpenMenu(null);
        trigger?.focus();
        return;
      }
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        event.stopPropagation();
        const idx = menuOrder.indexOf(openMenu);
        const delta = event.key === 'ArrowRight' ? 1 : -1;
        const nextMenu = menuOrder[(idx + delta + menuOrder.length) % menuOrder.length];
        openMenuRef.current = nextMenu;
        setOpenMenu(nextMenu);
        triggerRefs.current[nextMenu]?.focus();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        const items = getEnabledMenuItems(dropdownRef.current);
        if (!items.length) return;
        event.preventDefault();
        event.stopPropagation();
        const activeIndex = items.indexOf(document.activeElement as HTMLButtonElement);
        let nextIndex = 0;
        if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = items.length - 1;
        else if (event.key === 'ArrowDown') nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % items.length;
        else nextIndex = activeIndex <= 0 ? items.length - 1 : activeIndex - 1;
        items[nextIndex]?.focus();
        return;
      }
      if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key !== 'Tab' && event.key !== 'Enter' && event.key !== ' ') {
        event.stopPropagation();
      }
    };
    const handleBlur = () => setOpenMenu(null);
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleBlur);
    };
  }, [menuOrder, openMenu, openMenuRef]);

  const handleMenubarBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    const activeMenu = openMenuRef.current;
    if (!activeMenu) return;
    const nextFocused = event.relatedTarget;
    if (nextFocused === null) return;
    const activeTrigger = triggerRefs.current[activeMenu];
    const staysInActiveMenu = nextFocused instanceof Node && (nextFocused === activeTrigger || Boolean(dropdownRef.current?.contains(nextFocused)));
    if (!staysInActiveMenu) {
      openMenuRef.current = null;
      setOpenMenu(null);
    }
  };

  const handleTriggerKeyDown = (menu: MenuId, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' && openMenu !== menu) {
      event.preventDefault();
      setOpenMenu(menu);
      window.requestAnimationFrame(() => {
        getEnabledMenuItems(dropdownRef.current)[0]?.focus();
      });
    } else if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && !openMenu) {
      event.preventDefault();
      const idx = menuOrder.indexOf(menu);
      const delta = event.key === 'ArrowRight' ? 1 : -1;
      triggerRefs.current[menuOrder[(idx + delta + menuOrder.length) % menuOrder.length]]?.focus();
    }
  };

  return {
    openMenu,
    setOpenMenu,
    menubarRef,
    triggerRefs,
    dropdownRef,
    handleMenubarBlur,
    handleTriggerKeyDown
  };
}
