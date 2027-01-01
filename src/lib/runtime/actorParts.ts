import { Container } from 'pixi.js';
import { actorAtlasFrames, gafSources } from '../../mock/gafManifest';
import { actorRuntimeManifest } from './gafRuntimeManifest';
import { createGafClip, type CreateGafClipOptions, type GafMovieClip } from './gafMovieClip';
import { actorPartRuntime } from './twlibPartRuntime';

export function makeActorPartClip(
  library: string,
  failedTextures: Set<string>,
  options: CreateGafClipOptions = {}
): GafMovieClip {
  return createGafClip(
    failedTextures,
    library,
    actorRuntimeManifest,
    gafSources.actorTexture,
    actorAtlasFrames[library] ?? [],
    options
  );
}

/**
 * ActorPart matches the old TWLibLib wrapper: it owns a MovieClip and exposes
 * setFrame(frame, scale). It is intentionally NOT a PIXI Container — only its
 * `.clip` (and `.container` for head/cape) gets parented into the scene graph,
 * which mirrors how ActorClip uses ActorHead / ActorCape in TWLibLib.
 */
export class ActorPart {
  clip: GafMovieClip;

  constructor(library: string, failedTextures: Set<string>, options: CreateGafClipOptions = {}) {
    this.clip = makeActorPartClip(library, failedTextures, options);
  }

  setFrame(frame: number, scale = 1): void {
    this.clip.gotoAndStop(frame);
    this.clip.scale.set(scale);
  }

  get frame(): number {
    return this.clip.currentFrame;
  }
}

export class ActorHand extends ActorPart {
  constructor(failedTextures: Set<string>) {
    super(actorPartRuntime.hand.library, failedTextures);
  }
}

export class ActorFoot extends ActorPart {
  constructor(failedTextures: Set<string>) {
    super(actorPartRuntime.foot.library, failedTextures);
  }
}

/**
 * In TWLibLib ActorCape the `scale` scalar applies only to `this.clip` (inherited
 * from ActorPart.setFrame), leaving `this.container` to inherit the GAF slot matrix.
 */
export class ActorCape extends ActorPart {
  container: Container;

  constructor(failedTextures: Set<string>) {
    super(actorPartRuntime.cape.library, failedTextures, { nestedTimelineFrame: 'first' });
    this.container = new Container();
    this.container.addChild(this.clip);
  }
}

export class ActorHead extends ActorPart {
  container: Container;
  private _disguise: Container | null = null;

  constructor(failedTextures: Set<string>) {
    super(actorPartRuntime.head.library, failedTextures);
    this.container = new Container();
    this.container.addChild(this.clip);
  }

  setDisguise(root: Container): void {
    this.removeDisguise();
    this._disguise = root;
    root.name = 'disguise';
    const clipIndex = this.container.getChildIndex(this.clip);
    this.container.addChildAt(root, clipIndex + 1);
    this.clip.visible = false;
  }

  removeDisguise(): void {
    const current = this._disguise;
    if (!current) {
      this.clip.visible = true;
      return;
    }
    current.alpha = 1;
    if (current.parent === this.container) {
      this.container.removeChild(current);
    }
    this._disguise = null;
    this.clip.visible = true;
  }

  get disguise(): Container | null {
    return this._disguise;
  }
}
