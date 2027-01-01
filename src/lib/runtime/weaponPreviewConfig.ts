import { actorRuntimeManifest } from './gafRuntimeManifest';
import { resolveGafTimelineId } from './gafTimelineUtils';
import { weaponRuntimeHasTimeline } from './weaponRuntimeManifest';

export type WeaponClipSource = 'actor' | 'assets';

export interface WeaponPreviewClipConfig {
  linkage: string;
  source: WeaponClipSource;
}

export interface WeaponPreviewConfig {
  frameName: string;
  clip: string;
  weaponClip?: string;
  animClip?: {
    weapon?: string;
    reload?: string;
  };
}

export const WEAPON_PREVIEW_CONFIGS: readonly WeaponPreviewConfig[] = [
  { frameName: 'HANDGUN_TYPE', clip: 'lib_handgun', animClip: { weapon: 'anim_handgun', reload: 'anim_handgun_reload' } },
  { frameName: 'RIFLE_TYPE', clip: 'lib_rifle', animClip: { weapon: 'anim_rifle', reload: 'anim_rifle_reload' } },
  { frameName: 'SNIPEGUN_TYPE', clip: 'lib_snipegun', animClip: { weapon: 'anim_sniper', reload: 'anim_sniper_reload' } },
  { frameName: 'SHOTGUN_TYPE', clip: 'lib_shotgun', animClip: { weapon: 'anim_shotgun', reload: 'anim_shotgun_reload' } },
  { frameName: 'BOW_TYPE', clip: 'lib_bow' },
  {
    frameName: 'ANAESTHETIC',
    clip: 'lib_weapon_anaesthetic',
    animClip: { weapon: 'anim_anaestheticRifle', reload: 'anim_anaestheticRifle_reload' }
  },
  {
    frameName: 'FLAMETHROWER_TYPE',
    clip: 'lib_weapon_icon_flamethrower',
    animClip: { weapon: 'anim_flamethrower', reload: 'anim_flamethrower_reload' }
  },
  { frameName: 'LAUNCHER_TYPE', clip: 'lib_weapon_icon_launcher', animClip: { weapon: 'anim_rocketlauncher' } },
  {
    frameName: 'DOUBLEGUNS_TYPE',
    clip: 'lib_doubleguns',
    animClip: { weapon: 'anim_silvereagle', reload: 'anim_silvereagle_reload' }
  },
  { frameName: 'GATLING', clip: 'lib_icon_gatling', weaponClip: 'lib_weapon_gatling' },
  { frameName: 'LASERGUN', clip: 'lib_weapon_lasergun', animClip: { weapon: 'anim_lasergun' } },
  { frameName: 'SHURIKEN', clip: 'lib_shuriken_icon' },
  { frameName: 'MINIGUN', clip: 'lib_minigun', animClip: { weapon: 'anim_minigun' } },
  { frameName: 'KNIFE_TYPE', clip: 'lib_knife' },
  { frameName: 'HOOK_TYPE', clip: 'lib_hook' },
  { frameName: 'SWORD_TYPE', clip: 'lib_sword' },
  { frameName: 'SHIELD_TYPE', clip: 'lib_shieldweapon' },
  { frameName: 'FRISBEE_TYPE', clip: 'lib_frisbee' },
  { frameName: 'SCYTHE', clip: 'lib_weapon_scythe' },
  { frameName: 'GIANTAXE_TYPE', clip: 'lib_giantAxe' },
  { frameName: 'GRENADE_TYPE', clip: 'lib_timebomb' },
  { frameName: 'ICESABER_TYPE', clip: 'lib_icon_icesaber' },
  { frameName: 'ESHOSTSTAFF', clip: 'lib_icon_eshoststaff' },
  { frameName: 'BITE_TYPE', clip: 'lib_zombie_claw' },
  { frameName: 'SPIT_TYPE', clip: 'lib_zombie_claw' },
  { frameName: 'NUNCHAKU', clip: 'lib_weapon_nunchaku' },
  { frameName: 'BLADE_TYPE', clip: 'lib_actor_blade' },
  { frameName: 'REVENGE_BLADE', clip: 'lib_actor_blade' },
  { frameName: 'MAGIC_WAND', clip: 'lib_weapon_magicwand' }
];

function bodyFrameNameFromLabel(label: string): string {
  return label.replace(/^(IDLE|FIRE|RELOAD)_/, '');
}

export function findWeaponPreviewConfig(label: string): WeaponPreviewConfig | null {
  const frameName = bodyFrameNameFromLabel(label);
  if (frameName === 'KONGFU_TYPE') return null;
  return WEAPON_PREVIEW_CONFIGS.find((config) => frameName.startsWith(config.frameName)) ?? null;
}

function resolvePreviewClip(
  linkage: string | undefined,
  preferredSource?: WeaponClipSource
): WeaponPreviewClipConfig | null {
  if (!linkage) return null;

  const hasActorClip = !!actorRuntimeManifest && !!resolveGafTimelineId(actorRuntimeManifest, linkage);
  const hasAssetsClip = weaponRuntimeHasTimeline(linkage);

  if (preferredSource === 'actor' && hasActorClip) return { linkage, source: 'actor' };
  if (preferredSource === 'assets' && hasAssetsClip) return { linkage, source: 'assets' };
  if (hasAssetsClip) return { linkage, source: 'assets' };
  if (hasActorClip) return { linkage, source: 'actor' };
  return null;
}

export function resolveWeaponClipConfig(config: WeaponPreviewConfig): WeaponPreviewClipConfig | null {
  return (
    resolvePreviewClip(config.animClip?.weapon, 'actor') ??
    resolvePreviewClip(config.weaponClip) ??
    resolvePreviewClip(config.clip)
  );
}

export function resolveReloadClipConfig(config: WeaponPreviewConfig): WeaponPreviewClipConfig | null {
  return (
    resolvePreviewClip(config.animClip?.reload, 'actor') ??
    resolvePreviewClip(config.weaponClip) ??
    resolvePreviewClip(config.clip)
  );
}

/** True only when the selected sequence actually draws an assets-atlas clip. */
export function actorAnimationUsesWeaponAtlas(label: string): boolean {
  const config = findWeaponPreviewConfig(label);
  return config != null && (
    resolveWeaponClipConfig(config)?.source === 'assets' ||
    resolveReloadClipConfig(config)?.source === 'assets'
  );
}
