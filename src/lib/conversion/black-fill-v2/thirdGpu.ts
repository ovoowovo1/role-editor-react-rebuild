import { cpuScore, type Score, texture } from './thirdOptimize';
import { gradients, seedShader, waveShader } from './thirdShaders';
import type { Grid, Material, Pose } from './types';

const GPU_SHADER_STAGE_COMPUTE = 4;
const GPU_BUFFER_USAGE_MAP_READ = 1;
const GPU_BUFFER_USAGE_COPY_SRC = 4;
const GPU_BUFFER_USAGE_COPY_DST = 8;
const GPU_BUFFER_USAGE_STORAGE = 128;
const GPU_MAP_MODE_READ = 1;

// The editor also builds with DOM libraries predating WebGPU. Only require
// the compute subset used by this worker, with no runtime package imports.
interface BufferGPU {
  size: number;
  mapAsync(mode: number, offset: number, size: number): Promise<void>;
  getMappedRange(offset: number, size: number): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}
interface Device {
  lost: Promise<unknown>;
  destroy(): void;
  createBuffer(options: { size: number; usage: number }): BufferGPU;
  createShaderModule(options: { code: string }): object;
  createComputePipelineAsync(options: object): Promise<object>;
  createBindGroupLayout(options: object): object;
  createPipelineLayout(options: object): object;
  createBindGroup(options: object): object;
  queue: {
    writeBuffer(buffer: BufferGPU, offset: number, data: ArrayBufferView): void;
    submit(commands: object[]): void;
  };
  createCommandEncoder(): {
    clearBuffer(b: BufferGPU, offset: number, size: number): void;
    beginComputePass(): {
      setPipeline(p: object): void;
      setBindGroup(index: number, group: object): void;
      dispatchWorkgroups(x: number, y?: number): void;
      end(): void;
    };
    copyBufferToBuffer(src: BufferGPU, a: number, dst: BufferGPU, b: number, size: number): void;
    finish(): object;
  };
}
interface ComputeNavigator {
  gpu?: { requestAdapter(opts: object): Promise<{ requestDevice(): Promise<Device> } | null> };
}

export async function openThirdDevice() {
  const gpu = (globalThis.navigator as ComputeNavigator | undefined)?.gpu;
  const adapter = await gpu?.requestAdapter({});
  if (!adapter) throw Error('WebGPU unavailable');
  return new ThirdCompute(await adapter.requestDevice());
}

export function packPoses(stack: Pose[]) {
  const data = new Float32Array(stack.length * 6);
  stack.forEach((p, i) => {
    data.set([p.x, p.y, p.sx, p.sy, p.cos, p.sin], i * 6);
  });
  return data;
}

export class ThirdCompute {
  private buffers: (BufferGPU | undefined)[] = [];
  private pipelines = new Map<string, Map<string, object>>();
  private layout: object;
  private pipelineLayout: object;
  private group: object | undefined;
  private lost = false;
  private lastRaster?: Uint8Array;
  constructor(private device: Device) {
    void device.lost.then(() => {
      this.lost = true;
    });
    this.layout = device.createBindGroupLayout({
      entries: Array.from({ length: 6 }, (_, binding) => ({
        binding,
        visibility: GPU_SHADER_STAGE_COMPUTE,
        buffer: { type: binding === 3 || binding === 5 ? 'storage' : 'read-only-storage' }
      }))
    });
    this.pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
  }
  close() {
    this.device.destroy();
  }
  async fine(grid: Grid, m: Material, stack: Pose[], cyan: number, threshold: number) {
    const { width, height, step, x, y, zone } = grid;
    const tiles = Math.ceil(width / 96) * Math.ceil(height / 96);
    return this.run(
      waveShader,
      [
        ['tile', tiles],
        ['fineScreen', Math.ceil(width / 16), Math.ceil(height / 16)]
      ],
      packPoses(stack),
      texture(m),
      zone,
      [x, y, step, width, height, stack.length, threshold, -1, cyan],
      3,
      tiles * 64,
      true
    );
  }
  async seed(grid: Grid, m: Material, current: Uint8Array, blocks: Pose[][], cyan: number, threshold: number) {
    const { width, height, step, x, y, zone } = grid;
    const bytes = new Uint8Array(((zone.length + 3) & ~3) + current.length);
    bytes.set(zone);
    bytes.set(current, bytes.length - current.length);
    const flat = blocks.flat();
    const pack = new Float32Array((blocks.length + flat.length) * 6);
    let offset = blocks.length;
    blocks.forEach((block, i) => {
      pack[6 * i] = offset;
      offset += block.length;
      pack[6 * i + 1] = offset;
    });
    pack.set(packPoses(flat), blocks.length * 6);
    return this.run(
      seedShader,
      [['seedBlock', Math.ceil(zone.length / 64), blocks.length]],
      pack,
      texture(m),
      bytes,
      [x, y, step, width, height, blocks.length, threshold, 0, cyan],
      3 * blocks.length
    );
  }
  // Keep the 8x opacity raster on the device across rounds. Only compact
  // anchor coordinates, angles and per-proposal gains cross the boundary.
  wave(grid: Grid, m: Material, rays: number[][]) {
    const { width, height, step, x, y, zone } = grid;
    const tiles = Math.ceil(width / 96) * Math.ceil(height / 96);
    const words = tiles * 64 + zone.length;
    const tex = new Float32Array(930);
    tex.set(texture(m));
    tex.set(rays.flat(), 850);
    return {
      advance: async (stack: Pose[], initial: boolean) => {
        if (stack.length > 2048) throw Error('Wave capacity');
        await this.run(
          waveShader,
          [
            ['tile', tiles],
            ['advance', Math.ceil(width / 16), Math.ceil(height / 16)]
          ],
          packPoses(stack),
          tex,
          zone,
          [x, y, step, width, height, stack.length, 0, 0, +initial],
          1,
          words,
          true
        );
      },
      boundary: async (size: number, side: number, shift: number) => {
        const cols = Math.ceil((width + shift) / side),
          rows = Math.ceil((height + shift) / side);
        const raw = await this.run(
          waveShader,
          [['boundary', cols, rows]],
          new Float32Array(6),
          tex,
          zone,
          [x, y, step, width, height, size, side, shift, 0],
          1 + 2 * cols * rows,
          words,
          true
        );
        const angles = new Float32Array(raw.buffer);
        const anchors: { i: number; angle: number }[] = [];
        for (let k = 1; k < raw.length; k += 2) if (raw[k]) anchors.push({ i: raw[k] - 1, angle: angles[k + 1] });
        return { remaining: raw[0], anchors: anchors.sort((a, b) => a.i - b.i) };
      },
      measure: async (poses: Pose[]) => {
        if (poses.length > 65535) throw Error('Too many wave proposals');
        return this.run(
          waveShader,
          [['measure', poses.length]],
          packPoses(poses),
          tex,
          zone,
          [x, y, step, width, height, poses.length, 0, 0, 0],
          poses.length,
          words,
          true
        );
      }
    };
  }
  async run(
    code: string,
    kernels: [string, number, number?][],
    data: Float32Array,
    tex: Float32Array,
    raster: Uint8Array,
    params: number[],
    words: number,
    binWords = 1,
    cache = false
  ) {
    const device = this.device;
    if (this.lost) throw Error('WebGPU lost');
    let codePipelines = this.pipelines.get(code);
    if (!codePipelines) {
      codePipelines = new Map();
      this.pipelines.set(code, codePipelines);
    }
    let shaderModule: object | undefined;
    for (const [entryPoint] of kernels)
      if (!codePipelines.has(entryPoint)) {
        shaderModule ??= device.createShaderModule({ code });
        codePipelines.set(
          entryPoint,
          await device.createComputePipelineAsync({
            layout: this.pipelineLayout,
            compute: { module: shaderModule, entryPoint }
          })
        );
      }
    // STORAGE | COPY_DST for inputs. Add COPY_SRC for the result and
    // use MAP_READ | COPY_DST for its staging buffer.
    const sizes = [data.byteLength, tex.byteLength, raster.byteLength, binWords * 4, params.length * 4, words * 4, words * 4];
    const B = this.buffers;
    const inputUsage = GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST;
    const outputUsage = inputUsage | GPU_BUFFER_USAGE_COPY_SRC;
    const stagingUsage = GPU_BUFFER_USAGE_MAP_READ | GPU_BUFFER_USAGE_COPY_DST;
    sizes.forEach((len, i) => {
      const size = Math.max(48, Math.ceil(len / 4) * 4);
      const current = B[i];
      if (current && current.size >= size) return;
      B[i] = undefined;
      this.group = undefined;
      current?.destroy();
      B[i] = device.createBuffer({ size, usage: i === 6 ? stagingUsage : i === 5 ? outputUsage : inputUsage });
    });
    const activeBuffers = B as BufferGPU[];
    this.group ??= device.createBindGroup({
      layout: this.layout,
      entries: activeBuffers.slice(0, 6).map((buffer, binding) => ({ binding, resource: { buffer } }))
    });
    const write = (i: number, a: ArrayBufferView) => device.queue.writeBuffer(activeBuffers[i], 0, a);
    write(0, data);
    write(1, tex);
    if (!cache || raster !== this.lastRaster) {
      if (raster.length % 4) {
        const padded = new Uint8Array((raster.length + 3) & ~3);
        padded.set(raster);
        write(2, padded);
      } else write(2, raster);
      this.lastRaster = cache ? raster : undefined;
    }
    write(4, new Float32Array(params));
    const encoder = device.createCommandEncoder();
    encoder.clearBuffer(activeBuffers[5], 0, words * 4);
    const pass = encoder.beginComputePass();
    for (const [key, x, y] of kernels) {
      pass.setPipeline(codePipelines.get(key)!);
      pass.setBindGroup(0, this.group);
      pass.dispatchWorkgroups(x, y);
    }
    pass.end();
    encoder.copyBufferToBuffer(activeBuffers[5], 0, activeBuffers[6], 0, words * 4);
    device.queue.submit([encoder.finish()]);
    await activeBuffers[6].mapAsync(GPU_MAP_MODE_READ, 0, words * 4);
    try {
      if (this.lost) throw Error('WebGPU lost');
      return new Uint32Array(activeBuffers[6].getMappedRange(0, words * 4).slice(0));
    } finally {
      activeBuffers[6].unmap();
    }
  }
  scorer(grid: Grid, m: Material): Score {
    const tex = texture(m);
    const { x, y, step, width, height, zone } = grid;
    const tiles = Math.ceil(width / 96) * Math.ceil(height / 96);
    return async (p, n, stride, seed, penalty) => {
      // Sample four times as many points for parallel refinement of narrow edges.
      if (stride % 2 === 0) stride /= 2;
      const groups = Math.ceil((tiles * (96 / stride) ** 2) / 64);
      if (groups > 65535) throw Error('White fill grid exceeds WebGPU dispatch limit');
      const raw = await this.run(
        gradients,
        [
          ['tile', tiles],
          ['render', groups]
        ],
        p,
        tex,
        zone,
        [x, y, step, width, height, n, stride, seed, penalty],
        6 * n,
        64 * tiles,
        true
      );
      return new Float32Array(raw.buffer);
    };
  }
}

// Each dispatch is stateless with respect to the optimizer. If a device
// disappears, replay just the unfinished batch using the retained CPU data.
export class ThirdBackend {
  private device?: ThirdCompute;
  private cpu = false;
  constructor(
    private status: (state: 'retrying' | 'cpu' | 'webgpu') => void,
    private open = openThirdDevice
  ) {}
  close() {
    this.device?.close();
    this.device = undefined;
  }
  async dispatch<T>(task: (d: ThirdCompute) => Promise<T>): Promise<T | null> {
    if (this.cpu) return null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (!this.device) {
          this.device = await this.open();
          this.status('webgpu');
        }
        return await task(this.device);
      } catch (error) {
        this.close();
        if (!attempt) this.status('retrying');
        else console.warn('Third WebGPU', error);
      }
    }
    this.cpu = true;
    this.status('cpu');
    return null;
  }
  get available() {
    return !this.cpu;
  }
  scorer(grid: Grid, m: Material, capacity: number): Score {
    let fallback: Score | undefined, active: ThirdCompute | undefined, score: Score;
    return async (...args) => {
      const g = await this.dispatch(device => {
        if (active !== device) {
          active = device;
          score = device.scorer(grid, m);
        }
        return score(...args);
      });
      if (g) return g;
      fallback ??= cpuScore(grid, m, capacity);
      return fallback(...args);
    };
  }
}
