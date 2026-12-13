import { useState } from 'react';

export function useShellDialogs() {
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [insertSettingsOpen, setInsertSettingsOpen] = useState(false);
  const [weaponAnimationOpen, setWeaponAnimationOpen] = useState(false);

  return {
    shortcutsOpen,
    setShortcutsOpen,
    insertSettingsOpen,
    setInsertSettingsOpen,
    weaponAnimationOpen,
    setWeaponAnimationOpen
  };
}
