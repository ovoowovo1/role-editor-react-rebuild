export interface PinwheelVerifyResult {
  coveredRatio: number;
  leakRatio: number;
  mask: Uint8Array;
  cells: Uint8Array;
}
