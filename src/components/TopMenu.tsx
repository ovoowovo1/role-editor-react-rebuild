import { memo, useRef, type ChangeEvent, type ReactNode } from 'react';
import { t, useLocale } from '../i18n';
import { camps, genders } from '../mock/options';
import type { GenderCode } from '../types/role';
import { useMenubarController } from './useMenubarController';

interface TopMenuProps {
  camp: string;
  gender: GenderCode;
  canUndo: boolean;
  canRedo: boolean;
  status: string;
  onImport(file: File): void;
  onMerge(file: File): void;
  onDownloadTwrole(): void;
  onExportJson(): void;
  onOpenExportPng(): void;
  onToggleLocale(): void;
  onUndo(): void;
  onRedo(): void;
  onCampChange(camp: string): void;
  onGenderChange(gender: GenderCode): void;
  onOpenShortcuts(): void;
  onOpenInsertSettings(): void;
  collabSlot?: ReactNode;
}

const ROLE_FILE_ACCEPT = '.twrole,.json,application/json';
const MENU_ORDER = ['file', 'edit', 'help'] as const;
type MenuId = (typeof MENU_ORDER)[number];
type OpenMenuId = MenuId | null;

export const TopMenu = memo(function TopMenu({
  camp,
  gender,
  canUndo,
  canRedo,
  status,
  onImport,
  onMerge,
  onDownloadTwrole,
  onExportJson,
  onOpenExportPng,
  onToggleLocale,
  onUndo,
  onRedo,
  onCampChange,
  onGenderChange,
  onOpenShortcuts,
  onOpenInsertSettings,
  collabSlot
}: TopMenuProps) {
  useLocale();
  const {
    openMenu,
    setOpenMenu,
    menubarRef,
    triggerRefs,
    dropdownRef,
    handleMenubarBlur,
    handleTriggerKeyDown
  } = useMenubarController<MenuId>(MENU_ORDER);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const mergeInputRef = useRef<HTMLInputElement | null>(null);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>, handler: (file: File) => void) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) handler(file);
  };

  const runAndClose = (action: () => void) => {
    setOpenMenu(null);
    action();
  };

  const toggleMenu = (menu: Exclude<OpenMenuId, null>) => {
    setOpenMenu((current) => (current === menu ? null : menu));
  };

  const hoverMenu = (menu: Exclude<OpenMenuId, null>, pointerType: string) => {
    if (pointerType && pointerType !== 'mouse') return;
    setOpenMenu((current) => (current ? menu : current));
  };

  return (
    <header className="menu-bar vscode-menu-header">
      {/* Always-mounted hidden file inputs keep direct file-input selection working when menus are closed */}
      <input
        ref={importInputRef}
        type="file"
        accept={ROLE_FILE_ACCEPT}
        data-testid="import-file-input"
        style={{ display: 'none' }}
        onChange={(event) => handleFileChange(event, onImport)}
      />
      <input
        ref={mergeInputRef}
        type="file"
        accept={ROLE_FILE_ACCEPT}
        data-testid="merge-file-input"
        style={{ display: 'none' }}
        onChange={(event) => handleFileChange(event, onMerge)}
      />

      <div className="vscode-menu-tools">
        <div ref={menubarRef} className="vscode-menubar" role="menubar" aria-label={t('menu.fileActions')} onBlur={handleMenubarBlur}>
          <div className="vscode-menu">
            <button
              ref={(el) => { triggerRefs.current.file = el; }}
              type="button"
              className={`vscode-menu-trigger ${openMenu === 'file' ? 'open' : ''}`}
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'file'}
              data-testid="menu-file"
              onClick={() => toggleMenu('file')}
              onKeyDown={(event) => handleTriggerKeyDown('file', event)}
              onPointerEnter={(event) => hoverMenu('file', event.pointerType)}
            >
              {t('menu.file')}
            </button>
            {openMenu === 'file' ? (
              <div ref={dropdownRef} className="vscode-menu-dropdown" role="menu" aria-label={t('menu.file')} onMouseDown={(event) => event.preventDefault()}>
                <button
                  type="button"
                  className="vscode-menu-item"
                  role="menuitem"
                  data-testid="import-button"
                  onClick={() => runAndClose(() => importInputRef.current?.click())}
                >
                  <span>{t('menu.importFile')}</span>
                </button>
                <button
                  type="button"
                  className="vscode-menu-item"
                  role="menuitem"
                  data-testid="merge-button"
                  onClick={() => runAndClose(() => mergeInputRef.current?.click())}
                >
                  <span>{t('menu.mergeFile')}</span>
                </button>
                <div className="vscode-menu-separator" role="separator" />
                <button
                  type="button"
                  className="vscode-menu-item"
                  role="menuitem"
                  data-testid="download-twrole-button"
                  onClick={() => runAndClose(onDownloadTwrole)}
                >
                  <span>{t('menu.downloadTwrole')}</span>
                </button>
                <button
                  type="button"
                  className="vscode-menu-item"
                  role="menuitem"
                  data-testid="export-json-button"
                  onClick={() => runAndClose(onExportJson)}
                >
                  <span>{t('menu.exportJsonFile')}</span>
                </button>
                <button
                  type="button"
                  className="vscode-menu-item"
                  role="menuitem"
                  data-testid="export-png-button"
                  onClick={() => runAndClose(onOpenExportPng)}
                >
                  <span>{t('menu.exportPng')}</span>
                </button>
              </div>
            ) : null}
          </div>

          <div className="vscode-menu">
            <button
              ref={(el) => { triggerRefs.current.edit = el; }}
              type="button"
              className={`vscode-menu-trigger ${openMenu === 'edit' ? 'open' : ''}`}
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'edit'}
              data-testid="menu-edit"
              onClick={() => toggleMenu('edit')}
              onKeyDown={(event) => handleTriggerKeyDown('edit', event)}
              onPointerEnter={(event) => hoverMenu('edit', event.pointerType)}
            >
              {t('menu.edit')}
            </button>
            {openMenu === 'edit' ? (
              <div ref={dropdownRef} className="vscode-menu-dropdown" role="menu" aria-label={t('menu.edit')} onMouseDown={(event) => event.preventDefault()}>
                <button
                  type="button"
                  className="vscode-menu-item"
                  role="menuitem"
                  disabled={!canUndo}
                  onClick={() => runAndClose(onUndo)}
                >
                  <span>{t('menu.undoShort')}</span>
                  <kbd>Ctrl+Z</kbd>
                </button>
                <button
                  type="button"
                  className="vscode-menu-item"
                  role="menuitem"
                  disabled={!canRedo}
                  onClick={() => runAndClose(onRedo)}
                >
                  <span>{t('menu.redoShort')}</span>
                  <kbd>Ctrl+Y</kbd>
                </button>
                <div className="vscode-menu-separator" role="separator" />
                <button
                  type="button"
                  className="vscode-menu-item"
                  role="menuitem"
                  data-testid="insert-settings-button"
                  onClick={() => runAndClose(onOpenInsertSettings)}
                >
                  <span>{t('menu.insertSettings')}</span>
                </button>
              </div>
            ) : null}
          </div>

          <div className="vscode-menu">
            <button
              ref={(el) => { triggerRefs.current.help = el; }}
              type="button"
              className={`vscode-menu-trigger ${openMenu === 'help' ? 'open' : ''}`}
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'help'}
              data-testid="menu-help"
              onClick={() => toggleMenu('help')}
              onKeyDown={(event) => handleTriggerKeyDown('help', event)}
              onPointerEnter={(event) => hoverMenu('help', event.pointerType)}
            >
              {t('menu.help')}
            </button>
            {openMenu === 'help' ? (
              <div ref={dropdownRef} className="vscode-menu-dropdown" role="menu" aria-label={t('menu.help')} onMouseDown={(event) => event.preventDefault()}>
                <button
                  type="button"
                  className="vscode-menu-item"
                  role="menuitem"
                  onClick={() => runAndClose(onOpenShortcuts)}
                >
                  <span>{t('menu.shortcutsTitle')}</span>
                </button>
                <div className="vscode-menu-separator" role="separator" />
                <button
                  type="button"
                  className="vscode-menu-item"
                  role="menuitem"
                  onClick={() => runAndClose(onToggleLocale)}
                >
                  <span>{t('menu.switchLanguage')}</span>
                </button>
              </div>
            ) : null}
          </div>
        </div>
        <div className="icon-actions vscode-quick-history" role="group" aria-label={t('menu.history')}>
          <button type="button" title={t('menu.undo')} aria-label={t('menu.undo')} data-testid="undo-button" disabled={!canUndo} onClick={onUndo}>
            ↶
          </button>
          <button type="button" title={t('menu.redo')} aria-label={t('menu.redo')} data-testid="redo-button" disabled={!canRedo} onClick={onRedo}>
            ↷
          </button>
        </div>
      </div>

      <div className="menu-context-area">
        {collabSlot}
        <div className="status-pill" role="status" aria-live="polite" title={status}>
          <span className="status-indicator" aria-hidden="true" />
          <span>{status}</span>
        </div>

        <div className="menu-selects">
          <label className="select-label">
            {t('menu.camp')}
            <select value={camp} onChange={(event) => onCampChange(event.target.value)}>
              {camps.map((item) => (
                <option key={item.code} value={item.code}>
                  {t(`camp.${item.code}`)}
                </option>
              ))}
            </select>
          </label>

          <label className="select-label">
            {t('menu.gender')}
            <select value={gender} onChange={(event) => onGenderChange(event.target.value as GenderCode)}>
              {genders.map((item) => (
                <option key={item.code} value={item.code}>
                  {t(item.code === 'male' ? 'gender.male' : 'gender.female')}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
    </header>
  );
});
