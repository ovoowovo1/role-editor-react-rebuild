import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState } from 'react';
import { t } from '../../i18n';
import { Modal } from '../ui/Modal';
import { InvalidLayerNumberError, InvalidLayerRangeError, LayerNumberOutOfRangeError, parseLayerNumberInput } from './layerListVirtualization';

interface SelectableLayerNumber {
  number: number;
  id: string;
}

interface SelectLayerDialogProps {
  open: boolean;
  selectableLayerNumbers: SelectableLayerNumber[];
  onConfirm(ids: string[]): void;
  onClose(): void;
}

export function SelectLayerDialog({ open, selectableLayerNumbers, onConfirm, onClose }: SelectLayerDialogProps) {
  const [inputValue, setInputValue] = useState('');
  const [inputError, setInputError] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setInputValue('');
    setInputError('');
  }, [open]);

  const handleConfirm = () => {
    let maxLayerNumber = 0;
    const idByNumber = new Map<number, string>();
    for (const { number, id } of selectableLayerNumbers) {
      maxLayerNumber = Math.max(maxLayerNumber, number);
      idByNumber.set(number, id);
    }
    let numbers: number[];
    try {
      numbers = parseLayerNumberInput(inputValue, maxLayerNumber);
    } catch (error) {
      if (error instanceof LayerNumberOutOfRangeError) {
        setInputError(t('layers.layerNotFound', { missing: String(error.layerNumber) }));
      } else if (error instanceof InvalidLayerRangeError) {
        setInputError(t('layers.invalidRange', { part: error.rawPart }));
      } else if (error instanceof InvalidLayerNumberError) {
        setInputError(t('layers.invalidItemNumber', { part: error.rawPart }));
      } else {
        setInputError(error instanceof Error ? error.message : String(error));
      }
      return;
    }

    const missing = numbers.filter(number => !idByNumber.has(number));
    if (!numbers.length) {
      setInputError(t('layers.enterOne'));
      return;
    }
    if (missing.length) {
      setInputError(t('layers.layerNotFound', { missing: missing.join(', ') }));
      return;
    }

    const ids = numbers.map(number => idByNumber.get(number)).filter((id): id is string => Boolean(id));
    onConfirm(ids);
    onClose();
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') handleConfirm();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('layers.selectItems')}
      closeLabel={t('layers.cancel')}
      size="small"
      titleId="select-items-title"
      initialFocusRef={inputRef}
      showCloseButton={false}
      footer={
        <>
          <button type="button" className="button button--secondary" onClick={onClose}>
            {t('layers.cancel')}
          </button>
          <button type="button" className="button button--primary" onClick={handleConfirm}>
            {t('layers.selectButton')}
          </button>
        </>
      }
    >
      <div className="dialog-form">
        <label className="dialog-field">
          <span>{t('layers.itemNumbers')}</span>
          <input
            ref={inputRef}
            className="form-input"
            value={inputValue}
            aria-invalid={Boolean(inputError)}
            aria-describedby={inputError ? 'select-layer-help select-layer-error' : 'select-layer-help'}
            onChange={event => {
              setInputValue(event.target.value);
              setInputError('');
            }}
            onKeyDown={handleInputKeyDown}
          />
        </label>
        <p id="select-layer-help" className="form-hint">
          {t('layers.selectHelp')}
        </p>
        {inputError ? (
          <p id="select-layer-error" className="form-error" role="alert">
            {inputError}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
