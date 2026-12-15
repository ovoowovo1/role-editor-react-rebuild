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

export function buildActorClipForRole(role: RoleDocument, failedTextures: Set<string>, bodyAnimationLabel: string): ActorClip {
  const actorClip = new ActorClip(failedTextures, bodyAnimationLabel);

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
  if (isRuntimeEmptyFrame('foot', footFrame)) {
    actorClip.rightFoot.clip.visible = false;
    actorClip.leftFoot.clip.visible = false;
  }

  const handScale = getRolePartScale(role, 'hand');
  actorClip.rightHand.setFrame(handFrame, handScale);
  actorClip.leftHand.setFrame(handFrame, handScale);
  if (isRuntimeEmptyFrame('hand', handFrame)) {
    actorClip.rightHand.clip.visible = false;
    actorClip.leftHand.clip.visible = false;
  }

  actorClip.capeClip.setFrame(capeFrame, getRolePartScale(role, 'cape'));
  if (isRuntimeEmptyFrame('cape', capeFrame)) {
    actorClip.capeClip.clip.visible = false;
  }

  actorClip.headClip.setFrame(headFrame, getRolePartScale(role, 'head'));

  return actorClip;
}

export { ACTOR_BODY_SCALE };
