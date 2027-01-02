import { COLLAB_PEER_COLORS } from '../../hooks/useCollabSession';

interface CollabColorSwatchesProps {
  selectedColor: string;
  onSelect(color: string): void;
}

export function CollabColorSwatches({ selectedColor, onSelect }: CollabColorSwatchesProps) {
  return (
    <div className="collab-color-swatches">
      {COLLAB_PEER_COLORS.map(color => (
        <button
          key={color}
          type="button"
          className={`collab-color-swatch ${selectedColor === color ? 'active' : ''}`}
          style={{ backgroundColor: color }}
          aria-label={color}
          aria-pressed={selectedColor === color}
          onClick={() => onSelect(color)}
        />
      ))}
    </div>
  );
}
