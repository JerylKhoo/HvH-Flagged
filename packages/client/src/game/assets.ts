/**
 * Babylon primitive mesh/material factories (§9). Spec §9 is explicit:
 * "use Babylon primitive capsules/boxes until the pipeline works, then swap
 * meshes in — don't let asset polish block milestone 2." This module ships
 * ONLY primitives for v1; glTF/glb loading via `SceneLoader` is future work
 * and can replace these factories' internals later without changing their
 * call sites in `Renderer.ts`.
 *
 * No camera references here (§2) — this module only builds meshes/materials.
 */

import { Color3 } from '@babylonjs/core/Maths/math.color';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { PointLight } from '@babylonjs/core/Lights/pointLight';
import type { Scene } from '@babylonjs/core/scene';
import { SIM_CONSTANTS, type AABB } from '@flagged/sim';

/** Build the low-poly player capsule mesh (radius/height from `SIM_CONSTANTS`). */
export function createPlayerCapsule(scene: Scene, name: string, color: Color3): Mesh {
  const capsule = MeshBuilder.CreateCapsule(
    name,
    {
      radius: SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS,
      height: SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT,
      tessellation: 12
    },
    scene
  );
  const material = new StandardMaterial(`${name}-mat`, scene);
  material.diffuseColor = color;
  material.specularColor = new Color3(0.1, 0.1, 0.1);
  capsule.material = material;
  // Capsule origin in Babylon is its center; sim's `pos` is the capsule base.
  // Renderer positions this mesh by offsetting +height/2 on y — see Renderer.ts.
  return capsule;
}

/** Build one AABB wall as a box mesh, positioned/sized to match sim geometry exactly. */
export function createWallMesh(scene: Scene, name: string, wall: AABB): Mesh {
  const size = {
    x: wall.max.x - wall.min.x,
    y: wall.max.y - wall.min.y,
    z: wall.max.z - wall.min.z
  };
  const box = MeshBuilder.CreateBox(name, { width: size.x, height: size.y, depth: size.z }, scene);
  box.position = new Vector3(
    (wall.min.x + wall.max.x) / 2,
    (wall.min.y + wall.max.y) / 2,
    (wall.min.z + wall.max.z) / 2
  );
  const material = new StandardMaterial(`${name}-mat`, scene);
  material.diffuseColor = new Color3(0.5, 0.5, 0.55);
  box.material = material;
  return box;
}

/** Build the ground plane mesh for the arena floor. */
export function createGroundMesh(scene: Scene, size = 200): Mesh {
  const ground = MeshBuilder.CreateGround('ground', { width: size, height: size }, scene);
  const material = new StandardMaterial('ground-mat', scene);
  material.diffuseColor = new Color3(0.25, 0.25, 0.28);
  ground.material = material;
  return ground;
}

/**
 * A ceiling slab, RENDER-ONLY — deliberately not part of `packages/sim`'s
 * `MapGeometry`, so it never affects LOS, hitscan, or the view gate.
 *
 * Why it exists: the arena's walls top out at 4m while the eye sits at 1.6m,
 * so from a spawn the far wall's top edge subtends only ~7° above eye level
 * against a ~45° vertical FOV. Roughly the top half of the screen was empty
 * backdrop, which a playtest read as "there is no map". Capping the arena
 * makes it read as an enclosed room without touching authoritative geometry.
 *
 * `backFaceCulling = false` so it stays visible from directly beneath.
 */
export function createCeilingMesh(scene: Scene, height: number, size = 60): Mesh {
  const ceiling = MeshBuilder.CreateGround('ceiling', { width: size, height: size }, scene);
  ceiling.position.y = height;
  ceiling.rotation.x = Math.PI; // face downwards, into the arena
  const material = new StandardMaterial('ceiling-mat', scene);
  // Mostly EMISSIVE, not diffuse. The scene's lights come from above, so a
  // purely diffuse ceiling is lit only on its top face and renders as near
  // black (measured rgb(9,10,15)) from underneath — which is exactly the
  // "empty void above the horizon" a playtest reported. Emissive gives the
  // underside a constant, readable tone regardless of light direction.
  material.diffuseColor = new Color3(0.05, 0.05, 0.07);
  material.emissiveColor = new Color3(0.19, 0.2, 0.25);
  material.specularColor = new Color3(0, 0, 0);
  material.backFaceCulling = false;
  ceiling.material = material;
  ceiling.isPickable = false;
  return ceiling;
}

/**
 * Build a simple box weapon viewmodel, parented to the first-person camera by
 * the caller.
 *
 * Lightened from 0.12 grey, which was effectively black against the dark
 * arena — the gun was on screen but invisible, reading as "there is no gun".
 * `emissiveColor` keeps it legible even when the viewmodel sits outside the
 * hemispheric light's best angle, since a first-person weapon should never
 * fall into shadow.
 */
export function createWeaponViewmodel(scene: Scene): Mesh {
  const gun = MeshBuilder.CreateBox('weapon-viewmodel', { width: 0.09, height: 0.09, depth: 0.55 }, scene);
  const material = new StandardMaterial('weapon-mat', scene);
  material.diffuseColor = new Color3(0.42, 0.44, 0.5);
  material.emissiveColor = new Color3(0.1, 0.11, 0.13);
  material.specularColor = new Color3(0.3, 0.3, 0.35);
  gun.material = material;
  gun.isPickable = false;
  return gun;
}

/**
 * A weapon mesh for an ENEMY player, parented to their capsule so you can see
 * what they are holding (the first-person viewmodel above is only ever
 * attached to your own camera, so remote players appeared unarmed).
 * Deliberately a separate factory: this one is world-space, pickable-free
 * scenery hanging off another player's transform, not a camera-parented
 * viewmodel, and it must not inherit the viewmodel's emissive boost.
 */
export function createEnemyWeaponMesh(scene: Scene, name: string): Mesh {
  const gun = MeshBuilder.CreateBox(name, { width: 0.1, height: 0.1, depth: 0.6 }, scene);
  const material = new StandardMaterial(`${name}-mat`, scene);
  material.diffuseColor = new Color3(0.3, 0.31, 0.36);
  material.specularColor = new Color3(0.2, 0.2, 0.25);
  gun.material = material;
  gun.isPickable = false;
  return gun;
}

/** Build a thin cylinder used as a hitscan tracer line, initially hidden/zero-length. */
export function createTracerMesh(scene: Scene, name: string): Mesh {
  // Thin: a tracer is seen END-ON by the player who fired it, so anything
  // chunky fills the screen rather than reading as a streak ("they are too
  // big"). 0.03 stays visible at arena distance without dominating the view.
  const tracer = MeshBuilder.CreateCylinder(name, { diameterTop: 0.03, diameterBottom: 0.03, height: 1 }, scene);
  const material = new StandardMaterial(`${name}-mat`, scene);
  material.emissiveColor = new Color3(1, 0.9, 0.45);
  material.disableLighting = true;
  // Additive-ish blending so the streak glows against dark geometry and does
  // not read as a solid grey rod when it crosses a lit wall.
  material.alpha = 0.85;
  material.alphaMode = 1; // Engine.ALPHA_ADD
  // Never occlude the shooter's own view: a tracer that starts near the eye
  // would otherwise draw over everything for its lifetime.
  tracer.renderingGroupId = 0;
  tracer.material = material;
  tracer.isPickable = false;
  tracer.setEnabled(false);
  return tracer;
}

/** Build the reusable muzzle-flash point light (starts disabled; `Renderer` flashes it). */
export function createMuzzleFlashLight(scene: Scene): PointLight {
  const light = new PointLight('muzzle-flash', new Vector3(0, 0, 0), scene);
  light.diffuse = new Color3(1, 0.8, 0.4);
  light.intensity = 0;
  light.range = 6;
  return light;
}

/** Build a small sphere used as one impact-spark particle stand-in. */
export function createImpactSparkMesh(scene: Scene, name: string): Mesh {
  const spark = MeshBuilder.CreateSphere(name, { diameter: 0.08, segments: 4 }, scene);
  const material = new StandardMaterial(`${name}-mat`, scene);
  material.emissiveColor = new Color3(1, 0.9, 0.5);
  material.disableLighting = true;
  spark.material = material;
  spark.isPickable = false;
  spark.setEnabled(false);
  return spark;
}

export const PLAYER_COLORS = {
  self: new Color3(0.25, 0.55, 0.95),
  enemy: new Color3(0.9, 0.25, 0.25)
} as const;
