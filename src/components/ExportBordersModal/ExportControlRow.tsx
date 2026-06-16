import { Slider } from "@/components/ui/slider";

interface Props {
  label: string;
  valueLabel: string;
  min: number;
  max: number;
  step?: number;
  value: number;
  onValueChange: (value: number) => void;
  disabled?: boolean;
}

const ExportControlRow = ({
  label,
  valueLabel,
  min,
  max,
  step = 1,
  value,
  onValueChange,
  disabled = false,
}: Props) => (
  <div className="flex items-center gap-3">
    <label className="text-xs text-muted-foreground shrink-0 w-20">
      {label}
    </label>
    <Slider
      min={min}
      max={max}
      step={step}
      value={[value]}
      onValueChange={(vals) => {
        const next = vals[0];
        if (next !== undefined) onValueChange(next);
      }}
      disabled={disabled}
      className="flex-1"
    />
    <span className="text-xs text-muted-foreground tabular-nums shrink-0 w-12 text-right">
      {valueLabel}
    </span>
  </div>
);

export default ExportControlRow;
