import { Container } from 'pixi.js';
import type { BodyPartTab, PartOption, RoleDocument } from '../../types/role';
import { getBodyPartOption } from '../../mock/options';
import { actorAtlasFrames, gafSources } from '../../mock/gafManifest';
import { ACTOR_BODY_SCALE } from '../runtime/actorClipAdapter';
import { ActorClip } from '../runtime/actorClip';
import { createActorGafClip, type GafMovieClip } from '../runtime/gafMovieClip';
import { actorRuntimeManifest } from '../runtime/gafRuntimeManifest';
import { actorPartRuntime, getPartFrame, isRuntimeEmptyFrame, sanitizePartScale } from '../runtime/twlibPartRuntime';
import {
  displayTransformPatchForHeadLayer,
  type DisplayTransformPatch
} from './characterStageHelpers';

function getRolePartFrame(role: RoleDocument, category: BodyPartTab, option: PartOption | undefined): number {
  return role.partFrames?.[category] ?? getPartFrame(option) ?? actorPartRuntime[category].defaultFrame;
}

function getRolePartScale(role: RoleDocument, category: BodyPartTab): number {
  return sanitizePartScale(role.partScales?.[category], 1);
}

function headLayerForRole(role: RoleDocument) {
  return role.headLayer ?? {
    x: 0,
    y: 0,
    scaleX: getRolePartScale(role, 'head'),
    scaleY: getRolePartScale(role, 'head'),
    rotation: 0,
    visible: true,
    opacity: 1
  };
}

export function applyDisplayTransform(wrapper: Container, patch: DisplayTransformPatch): void {
  wrapper.position.set(patch.x, patch.y);
  wrapper.rotation = patch.rotationRadians;
  wrapper.scale.set(patch.scaleX, patch.scaleY);
  wrapper.alpha = patch.alpha;
  wrapper.visible = patch.visible;
}

/** Build the persisted head layer or an identical visual clone for overlays. */
export function createHeadLayerClip(role: RoleDocument, failedTextures: Set<string>): GafMovieClip {
  const headLibrary = actorPartRuntime.head.library;
  const headLayerClip = createActorGafClip(
    failedTextures,
    headLibrary,
    actorRuntimeManifest,
    gafSources.actorTexture,
    actorAtlasFrames[headLibrary] ?? []
  );
  const headOption = getBodyPartOption('head', role.parts.head);
  const headFrame = getRolePartFrame(role, 'head', headOption);
  headLayerClip.gotoAndStop(headFrame);

  const headLayer = headLayerForRole(role);
  applyDisplayTransform(headLayerClip, displayTransformPatchForHeadLayer(headLayer, isRuntimeEmptyFrame('head', headFrame)));
  return headLayerClip;
}

export function prepareDisguiseRoot(
  role: RoleDocument,
  failedTextures: Set<string>
): { disguiseRoot: Container; headLayerClip: GafMovieClip } {
  const disguiseRoot = new Container();
  const headLayerClip = createHeadLayerClip(role, failedTextures);

  return { disguiseRoot, headLayerClip };
}

export function applyHeadLayerDisplayTransform(headLayerClip: GafMovieClip, role: RoleDocument): void {
  const headOption = getBodyPartOption('head', role.parts.head);
  const headFrame = getRolePartFrame(role, 'head', headOption);
  const headLayer = headLayerForRole(role);

  applyDisplayTransform(headLayerClip, displayTransformPatchForHeadLayer(headLayer, isRuntimeEmptyFrame('head', headFrame)));
}

export function syncActorClipParts(actorClip: ActorClip, role: RoleDocument): { headFrame: number } {
  const handOption = getBodyPartOption('hand', role.parts.hand);
  const footOption = getBodyPartOption('foot', role.parts.foot);
  const capeOption = getBodyPartOption('cape', role.parts.cape);
  const headOption = getBodyPartOption('head', role.parts.head);

  const handFrame = getRolePartFrame(role, 'hand', handOption);
  const footFrame = getRolePartFrame(role, 'foot', footOption);
  const capeFrame = getRolePartFrame(role, 'cape', capeOption);
  const headFrame = getRolePartFrame(role, 'head', headOption);

  actorClip.footContainer.scale.set(getRolePartScale(role, 'foot'));
  actorClip.rightFoot.setFrame(footFrame);
  actorClip.leftFoot.setFrame(footFrame);
  const footVisible = !isRuntimeEmptyFrame('foot', footFrame);
  actorClip.rightFoot.clip.visible = footVisible;
  actorClip.leftFoot.clip.visible = footVisible;

  const handScale = getRolePartScale(role, 'hand');
  actorClip.rightHand.setFrame(handFrame, handScale);
  actorClip.leftHand.setFrame(handFrame, handScale);
  const handVisible = !isRuntimeEmptyFrame('hand', handFrame);
  actorClip.rightHand.clip.visible = handVisible;
  actorClip.leftHand.clip.visible = handVisible;

  actorClip.capeClip.setFrame(capeFrame, getRolePartScale(role, 'cape'));
  actorClip.capeClip.clip.visible = !isRuntimeEmptyFrame('cape', capeFrame);

  actorClip.headClip.setFrame(headFrame, getRolePartScale(role, 'head'));
  if (actorClip.headClip.disguise) {
    actorClip.headClip.clip.visible = false;
  }

  return { headFrame };
}

export function syncActorParts(
  scene: {
    actorClip: ActorClip;
    headLayerClip: GafMovieClip;
    headLayerSelectionVisual: GafMovieClip;
  },
  role: RoleDocument
): { headFrameChanged: boolean } {
  const previousHeadFrame = scene.headLayerClip.currentFrame;
  const { headFrame } = syncActorClipParts(scene.actorClip, role);
  const headFrameChanged = previousHeadFrame !== headFrame;
  if (headFrameChanged) {
    scene.headLayerClip.gotoAndStop(headFrame);
    scene.headLayerSelectionVisual.gotoAndStop(headFrame);
  }
  applyHeadLayerDisplayTransform(scene.headLayerClip, role);
  return { headFrameChanged };
}

export function buildActorClipForRole(role: RoleDocument, failedTextures: Set<string>, bodyAnimationLabel: string): ActorClip {
  const actorClip = new ActorClip(failedTextures, bodyAnimationLabel);
  syncActorClipParts(actorClip, role);
  return actorClip;
}

export { ACTOR_BODY_SCALE };
