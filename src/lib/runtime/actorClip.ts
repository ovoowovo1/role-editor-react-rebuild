import { Container, Matrix } from 'pixi.js';
import { actorAtlasFrames, gafSources } from '../../mock/gafManifest';
import { actorRuntimeManifest } from './gafRuntimeManifest';
import { getLoadedWeaponRuntimeManifest } from './weaponRuntimeManifest';
import { actorPreviewSlots, type ActorPreviewSlot } from './actorClipAdapter';
import { DEFAULT_ACTOR_BODY_ANIMATION_LABEL } from './actorBodyAnimation';
import {
  applyMatrixToDisplayObject,
  createGafClip,
  GafMovieClip
} from './gafMovieClip';
import {
  ActorCape,
  ActorFoot,
  ActorHand,
  ActorHead,
  ActorPart,
  makeActorPartClip
} from './actorParts';
import {
  actorAnimationUsesWeaponAtlas,
  findWeaponPreviewConfig,
  resolveReloadClipConfig,
  resolveWeaponClipConfig,
  type WeaponPreviewClipConfig
} from './weaponPreviewConfig';

export {
  ActorCape,
  ActorFoot,
  ActorHand,
  ActorHead,
  ActorPart,
  actorAnimationUsesWeaponAtlas
};

const ACTOR_BODY_LIBRARY = 'actor01_body';
const scratchSlotMatrix = new Matrix();

function applySlotMatrix(target: Container, slot: ActorPreviewSlot): void {
  if (slot.matrix) {
    scratchSlotMatrix.set(
      slot.matrix.a,
      slot.matrix.b,
      slot.matrix.c,
      slot.matrix.d,
      slot.matrix.tx,
      slot.matrix.ty
    );
    applyMatrixToDisplayObject(target, scratchSlotMatrix);
  } else {
    const scale = slot.scale ?? 1;
    target.position.set(slot.x ?? 0, slot.y ?? 0);
    target.rotation = slot.rotation ?? 0;
    target.scale.set(slot.mirrorX ? -scale : scale, scale);
  }
  target.alpha = slot.alpha ?? 1;
}

function clearSlotChildren(slot: Container): void {
  for (const child of slot.removeChildren()) {
    if (!child.destroyed) {
      child.destroy({ children: true });
    }
  }
}

type NamedBodyAnimation = Container & {
  rightHand?: Container;
  leftHand?: Container;
  headClip?: Container;
  getNamedChild?(name: string): Container | undefined;
};

type FootContainer = Container & {
  loop: boolean;
  gotoAndPlay(frame: number): void;
};

function getNamedSlot(animation: NamedBodyAnimation, name: 'rightHand' | 'leftHand' | 'headClip'): Container | undefined {
  return animation.getNamedChild?.(name) ?? animation[name];
}

/**
 * ActorClip composes the body-attachment hierarchy consumed by DecoManager:
 *
 *   actorClip
 *     footContainer            (MovieClip-like; only loop/gotoAndPlay stubs)
 *       rightFootSlot          (slot: rightFoot matrix)
 *         rightFoot.clip
 *       leftFootSlot           (slot: leftFoot matrix)
 *         leftFoot.clip
 *     capeClip.container
 *       capeClip.clip
 *     body                     (actor01_body GAF timeline)
 *       animation.rightHand
 *         rightHand.clip
 *       animation.leftHand
 *         leftHand.clip
 *       animation.headClip
 *         headClip.container
 *
 * Body attachments intentionally use the old TWLibLib named GAF placeholders.
 */
export class ActorClip extends Container {
  footContainer: FootContainer;
  body: GafMovieClip;
  rightFoot: ActorFoot;
  leftFoot: ActorFoot;
  capeClip: ActorCape;
  rightHand: ActorHand;
  leftHand: ActorHand;
  headClip: ActorHead;
  private readonly _failedTextures: Set<string>;
  private _bodyAnimationLabel: string;
  private readonly _weaponClips = new Map<string, GafMovieClip>();

  constructor(failedTextures: Set<string>, bodyAnimationLabel = DEFAULT_ACTOR_BODY_ANIMATION_LABEL) {
    super();

    this._failedTextures = failedTextures;
    this._bodyAnimationLabel = bodyAnimationLabel;
    this.rightFoot = new ActorFoot(failedTextures);
    this.leftFoot = new ActorFoot(failedTextures);
    this.rightHand = new ActorHand(failedTextures);
    this.leftHand = new ActorHand(failedTextures);
    this.capeClip = new ActorCape(failedTextures);
    this.headClip = new ActorHead(failedTextures);
    this.body = makeActorPartClip(ACTOR_BODY_LIBRARY, failedTextures, {
      dedupeNamedParts: true,
      nestedTimelineFrame: 'sequence-relative'
    });

    const footContainer = new Container() as FootContainer;
    footContainer.loop = true;
    footContainer.gotoAndPlay = () => {};
    this.footContainer = footContainer;

    const rightFootSlot = new Container();
    applySlotMatrix(rightFootSlot, actorPreviewSlots.rightFoot);
    rightFootSlot.addChild(this.rightFoot.clip);
    footContainer.addChild(rightFootSlot);

    const leftFootSlot = new Container();
    applySlotMatrix(leftFootSlot, actorPreviewSlots.leftFoot);
    leftFootSlot.addChild(this.leftFoot.clip);
    footContainer.addChild(leftFootSlot);

    this.addChild(footContainer);

    applySlotMatrix(this.capeClip.container, actorPreviewSlots.cape);
    this.addChild(this.capeClip.container);

    this.setBodyFrame(bodyAnimationLabel);
    this.addChild(this.body);
    this.syncCapeToHead();
  }

  get bodyAnimation(): NamedBodyAnimation | null {
    const named = this.body.getNamedChild('animation');
    if (named instanceof Container) return named as NamedBodyAnimation;
    for (let index = this.body.children.length - 1; index >= 0; index--) {
      const child = this.body.children[index];
      if (child instanceof Container) return child as NamedBodyAnimation;
    }
    return null;
  }

  resetBodyFrame(): void {
    this.setBodyFrame(DEFAULT_ACTOR_BODY_ANIMATION_LABEL);
  }

  getBodyFrameRange(label = DEFAULT_ACTOR_BODY_ANIMATION_LABEL): { startFrame: number; endFrame: number } {
    const active = this.body.getActiveSequenceRange();
    const selected = this.body.getSequenceRange(label);
    const fallbackFrame = this.body.currentFrame;
    return active ?? selected ?? { startFrame: fallbackFrame, endFrame: fallbackFrame };
  }

  setBodyFrame(frame: number | string): void {
    if (typeof frame === 'string') {
      this._bodyAnimationLabel = frame;
    }
    this.detachBodyParts();
    this.detachWeaponParts();
    this.body.gotoAndStop(frame);
    this.attachBodyParts();
    this.attachWeaponParts();
    if (this.headClip.container.parent) this.syncCapeToHead();
  }

  private attachBodyParts(animation: NamedBodyAnimation | null = this.bodyAnimation): void {
    if (!animation) return;
    this.attachBodyPart(getNamedSlot(animation, 'rightHand'), this.rightHand.clip);
    this.attachBodyPart(getNamedSlot(animation, 'leftHand'), this.leftHand.clip);
    this.attachBodyPart(getNamedSlot(animation, 'headClip'), this.headClip.container);
  }

  private attachBodyPart(slot: Container | undefined, part: Container): void {
    if (!slot || part.parent === slot) return;
    slot.addChild(part);
  }

  private detachBodyParts(): void {
    this.detachBodyPart(this.rightHand.clip);
    this.detachBodyPart(this.leftHand.clip);
    this.detachBodyPart(this.headClip.container);
  }

  private detachBodyPart(part: Container): void {
    if (part.parent) {
      part.parent.removeChild(part);
    }
  }

  private detachWeaponParts(): void {
    for (const clip of this._weaponClips.values()) {
      if (!clip.destroyed && clip.parent) {
        clip.parent.removeChild(clip);
      }
    }
  }

  private pruneUnusedWeaponClips(activeKeys: ReadonlySet<string>): void {
    for (const [key, clip] of this._weaponClips) {
      if (activeKeys.has(key)) continue;
      this._weaponClips.delete(key);
      if (!clip.destroyed) {
        if (clip.parent) clip.parent.removeChild(clip);
        clip.destroy({ children: true });
      }
    }
  }

  private attachWeaponParts(animation: NamedBodyAnimation | null = this.bodyAnimation): void {
    const activeKeys = new Set<string>();
    const weaponConfig = animation ? findWeaponPreviewConfig(this._bodyAnimationLabel) : null;
    if (animation && weaponConfig) {
      const weaponClip = resolveWeaponClipConfig(weaponConfig);
      const reloadClip = resolveReloadClipConfig(weaponConfig);
      const sequenceFrame = this.getBodySequenceFrame();

      for (const child of animation.children) {
        if (!(child instanceof Container) || !child.name) continue;
        if (child.name.startsWith('weaponReload')) {
          this.attachWeaponClip(child, reloadClip, sequenceFrame, activeKeys);
        } else if (child.name.startsWith('weapon')) {
          this.attachWeaponClip(child, weaponClip, sequenceFrame, activeKeys);
        }
      }
    }
    this.pruneUnusedWeaponClips(activeKeys);
  }

  private attachWeaponClip(
    slot: Container,
    config: WeaponPreviewClipConfig | null,
    frame: number,
    activeKeys: Set<string>
  ): void {
    if (!config) {
      clearSlotChildren(slot);
      return;
    }
    const weaponKey = `${config.source}:${config.linkage}`;
    const cacheKey = `${slot.name}\u0000${weaponKey}`;
    activeKeys.add(cacheKey);
    let clip = this._weaponClips.get(cacheKey);
    if (clip && !clip.destroyed) {
      clip.gotoAndStop(frame);
    } else {
      clip = this.createWeaponClip(config, frame);
      clip.name = 'weaponPreview';
      (clip as GafMovieClip & { __weaponKey?: string }).__weaponKey = weaponKey;
      this._weaponClips.set(cacheKey, clip);
    }
    if (slot.children.length !== 1 || slot.children[0] !== clip) {
      for (const child of slot.removeChildren()) {
        if (child !== clip && !child.destroyed) {
          child.destroy({ children: true });
        }
      }
      slot.addChild(clip);
    }
  }

  private createWeaponClip(config: WeaponPreviewClipConfig, initialFrame: number): GafMovieClip {
    if (config.source === 'actor') {
      return createGafClip(
        this._failedTextures,
        config.linkage,
        actorRuntimeManifest,
        gafSources.actorTexture,
        actorAtlasFrames[config.linkage] ?? [],
        { initialFrame }
      );
    }
    return createGafClip(
      this._failedTextures,
      config.linkage,
      getLoadedWeaponRuntimeManifest(),
      gafSources.assetsTexture,
      [],
      { initialFrame }
    );
  }

  override destroy(options?: Parameters<Container['destroy']>[0]): void {
    // Detach owned parts before destroying `this.body` so `GafMovieClip.destroy`
    // does not cascade `{ texture: true, baseTexture: false }` into `disguiseRoot`
    // (which holds PIXI.Text baseTextures and cached fallback sprites).
    this.detachBodyParts();
    this.detachWeaponParts();
    super.destroy(options);
    for (const clip of this._weaponClips.values()) {
      if (!clip.destroyed) {
        clip.destroy(options ?? { children: true });
      }
    }
    this._weaponClips.clear();
    const owned: Container[] = [
      this.rightHand.clip,
      this.leftHand.clip,
      this.headClip.container,
      this.capeClip.container,
      this.rightFoot.clip,
      this.leftFoot.clip
    ];
    for (const part of owned) {
      if (!part.destroyed) {
        part.destroy(options ?? { children: true });
      }
    }
  }

  private getBodySequenceFrame(): number {
    const active = this.body.getActiveSequenceRange();
    if (!active) return this.body.currentFrame;
    return this.body.currentFrame - active.startFrame + 1;
  }

  private syncCapeToHead(): void {
    this.toLocal({ x: 0, y: 0 }, this.headClip.container, this.capeClip.container.position);
  }
}
