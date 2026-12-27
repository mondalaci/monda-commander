import * as THREE from 'three'

/**
 * The transferable half of a 3D model.
 *
 * Parsing a mesh is the one expensive part of showing a model, and doing it on
 * the renderer's main thread is what made stepping the cursor over a folder of
 * models feel sluggish: a large STL or GLB parsed synchronously and the next
 * keystroke waited behind it. The worker therefore parses the file and turns the
 * three.js scene into the plain data below — typed-array views into transferred
 * buffers, plus transferred ImageBitmaps for the maps — and the renderer only
 * rebuilds the lightweight three.js wrappers around them. Reconstruction never
 * walks vertices or decodes a picture; everything that costs time happens off
 * the UI thread.
 */
export type TypedArrayName =
  | 'Float32Array'
  | 'Float64Array'
  | 'Int8Array'
  | 'Uint8Array'
  | 'Uint8ClampedArray'
  | 'Int16Array'
  | 'Uint16Array'
  | 'Int32Array'
  | 'Uint32Array'

/** A typed array carried in one of the blueprint's transferred buffers. */
export interface SerializedArrayRef {
  buffer: number
  byteOffset: number
  /** Number of elements, not bytes. */
  length: number
  type: TypedArrayName
}

export interface SerializedAttribute {
  name: string
  ref: SerializedArrayRef
  itemSize: number
  normalized: boolean
  interleaved: { stride: number; offset: number } | null
}

export interface SerializedGeometry {
  attributes: SerializedAttribute[]
  index: SerializedAttribute | null
  groups: { start: number; count: number; materialIndex?: number }[]
  boundingBox: [number, number, number, number, number, number] | null
  boundingSphere: [number, number, number, number] | null
  drawRange: { start: number; count: number }
}

export interface SerializedTexture {
  image: number
  colorSpace: string
  flipY: boolean
  wrapS: number
  wrapT: number
  magFilter: number
  minFilter: number
  generateMipmaps: boolean
  repeat: [number, number]
  offset: [number, number]
  rotation: number
  center: [number, number]
  channel: number
  matrixAutoUpdate: boolean
  matrix: number[]
  anisotropy: number
}

export interface SerializedMaterial {
  type: string
  name: string
  color?: number
  emissive?: number
  specular?: number
  opacity?: number
  alphaTest?: number
  roughness?: number
  metalness?: number
  shininess?: number
  clearcoat?: number
  clearcoatRoughness?: number
  transmission?: number
  thickness?: number
  ior?: number
  reflectivity?: number
  emissiveIntensity?: number
  envMapIntensity?: number
  size?: number
  normalScale?: [number, number]
  side?: number
  transparent?: boolean
  depthWrite?: boolean
  depthTest?: boolean
  vertexColors?: boolean
  flatShading?: boolean
  wireframe?: boolean
  visible?: boolean
  sizeAttenuation?: boolean
  premultipliedAlpha?: boolean
  blending?: number
  maps: Record<string, SerializedTexture>
}

export interface SerializedSkin {
  bones: number[]
  boneInverses: number[][]
  bindMatrix: number[]
  bindMatrixInverse: number[]
  bindMode: string
}

export interface SerializedNode {
  id: number
  type:
    | 'Group'
    | 'Mesh'
    | 'SkinnedMesh'
    | 'Points'
    | 'LineSegments'
    | 'Line'
    | 'Bone'
    | 'Object3D'
  name: string
  position: [number, number, number]
  quaternion: [number, number, number, number]
  scale: [number, number, number]
  matrixAutoUpdate: boolean
  matrix: number[] | null
  visible: boolean
  children: SerializedNode[]
  geometry?: SerializedGeometry | null
  material?: SerializedMaterial | SerializedMaterial[] | null
  skin?: SerializedSkin | null
}

/** What the worker sends back: the tree plus the buffers and bitmaps it references. */
export interface SerializedScene {
  root: SerializedNode
  extraNodes: SerializedNode[]
  buffers: ArrayBuffer[]
  images: ImageBitmap[]
}

/** The parsed model, ready to instantiate cheaply each time a viewer mounts. */
export interface ModelBlueprint extends SerializedScene {
  /** An estimate of the memory the blueprint holds, for the cache's budget. */
  byteLength: number
}

const TYPED_ARRAYS: Record<
  TypedArrayName,
  new (buffer: ArrayBuffer, byteOffset: number, length: number) => THREE.TypedArray
> = {
  Float32Array,
  Float64Array,
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array
}

function typedArrayOf(ref: SerializedArrayRef, buffers: ArrayBuffer[]): THREE.TypedArray | null {
  const buffer = buffers[ref.buffer]
  const Ctor = TYPED_ARRAYS[ref.type]
  if (!buffer || !Ctor) return null
  try {
    return new Ctor(buffer, ref.byteOffset, ref.length)
  } catch {
    return null
  }
}

function instantiateGeometry(
  descriptor: SerializedGeometry,
  buffers: ArrayBuffer[]
): THREE.BufferGeometry | null {
  const geometry = new THREE.BufferGeometry()
  const interleaved = new Map<string, THREE.InterleavedBuffer>()

  for (const attribute of descriptor.attributes) {
    const array = typedArrayOf(attribute.ref, buffers)
    if (!array) continue
    let bufferAttribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute
    if (attribute.interleaved) {
      const key = `${attribute.ref.buffer}:${attribute.ref.byteOffset}:${attribute.ref.length}:${attribute.ref.type}:${attribute.interleaved.stride}`
      let data = interleaved.get(key)
      if (!data) {
        data = new THREE.InterleavedBuffer(array, attribute.interleaved.stride)
        interleaved.set(key, data)
      }
      bufferAttribute = new THREE.InterleavedBufferAttribute(
        data,
        attribute.itemSize,
        attribute.interleaved.offset,
        attribute.normalized
      )
    } else {
      bufferAttribute = new THREE.BufferAttribute(array, attribute.itemSize, attribute.normalized)
    }
    geometry.setAttribute(attribute.name, bufferAttribute)
  }

  if (descriptor.index) {
    const array = typedArrayOf(descriptor.index.ref, buffers)
    if (array) geometry.setIndex(new THREE.BufferAttribute(array, 1, descriptor.index.normalized))
  }

  for (const group of descriptor.groups) {
    geometry.addGroup(group.start, group.count, group.materialIndex ?? 0)
  }
  geometry.drawRange.start = descriptor.drawRange.start
  geometry.drawRange.count = descriptor.drawRange.count

  if (descriptor.boundingBox) {
    const [minX, minY, minZ, maxX, maxY, maxZ] = descriptor.boundingBox
    geometry.boundingBox = new THREE.Box3(
      new THREE.Vector3(minX, minY, minZ),
      new THREE.Vector3(maxX, maxY, maxZ)
    )
  }
  if (descriptor.boundingSphere) {
    const [x, y, z, radius] = descriptor.boundingSphere
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(x, y, z), radius)
  }

  return geometry
}

function instantiateTexture(
  descriptor: SerializedTexture,
  blueprint: ModelBlueprint,
  cache: Map<SerializedTexture, THREE.Texture>
): THREE.Texture | null {
  const known = cache.get(descriptor)
  if (known) return known
  const bitmap = blueprint.images[descriptor.image]
  if (!bitmap) return null

  const texture = new THREE.Texture(bitmap)
  texture.colorSpace = descriptor.colorSpace as THREE.ColorSpace
  texture.flipY = descriptor.flipY
  texture.wrapS = descriptor.wrapS as THREE.Wrapping
  texture.wrapT = descriptor.wrapT as THREE.Wrapping
  texture.magFilter = descriptor.magFilter as THREE.MagnificationTextureFilter
  texture.minFilter = descriptor.minFilter as THREE.MinificationTextureFilter
  texture.generateMipmaps = descriptor.generateMipmaps
  texture.repeat.set(descriptor.repeat[0], descriptor.repeat[1])
  texture.offset.set(descriptor.offset[0], descriptor.offset[1])
  texture.rotation = descriptor.rotation
  texture.center.set(descriptor.center[0], descriptor.center[1])
  texture.channel = descriptor.channel
  texture.anisotropy = descriptor.anisotropy
  texture.matrixAutoUpdate = descriptor.matrixAutoUpdate
  texture.matrix.fromArray(descriptor.matrix)
  texture.needsUpdate = true
  cache.set(descriptor, texture)
  return texture
}

function instantiateMaterial(
  descriptor: SerializedMaterial,
  blueprint: ModelBlueprint,
  textureCache: Map<SerializedTexture, THREE.Texture>
): THREE.Material {
  const lookup = THREE as unknown as Record<string, unknown>
  const Ctor = lookup[descriptor.type] as (new () => THREE.Material) | undefined
  const material =
    typeof Ctor === 'function'
      ? new Ctor()
      : new THREE.MeshStandardMaterial()
  const target = material as unknown as Record<string, unknown>

  if (descriptor.name) material.name = descriptor.name
  if (descriptor.color !== undefined) {
    ;(material as THREE.MeshStandardMaterial).color = new THREE.Color(descriptor.color)
  }
  if (descriptor.emissive !== undefined && 'emissive' in material) {
    ;(material as THREE.MeshStandardMaterial).emissive = new THREE.Color(descriptor.emissive)
  }
  if (descriptor.specular !== undefined && 'specular' in material) {
    ;(material as THREE.MeshPhongMaterial).specular = new THREE.Color(descriptor.specular)
  }
  if (descriptor.normalScale && 'normalScale' in material) {
    const scale = (material as THREE.MeshStandardMaterial).normalScale
    scale.set(descriptor.normalScale[0], descriptor.normalScale[1])
  }

  const scalars = [
    'opacity',
    'alphaTest',
    'roughness',
    'metalness',
    'shininess',
    'clearcoat',
    'clearcoatRoughness',
    'transmission',
    'thickness',
    'ior',
    'reflectivity',
    'emissiveIntensity',
    'envMapIntensity',
    'size',
    'side',
    'transparent',
    'depthWrite',
    'depthTest',
    'vertexColors',
    'flatShading',
    'wireframe',
    'visible',
    'sizeAttenuation',
    'premultipliedAlpha',
    'blending'
  ] as const
  for (const key of scalars) {
    const value = descriptor[key]
    if (value !== undefined) target[key] = value
  }

  for (const [key, textureDescriptor] of Object.entries(descriptor.maps)) {
    const texture = instantiateTexture(textureDescriptor, blueprint, textureCache)
    if (texture) target[key] = texture
  }

  return material
}

/**
 * Rebuild a three.js scene from a blueprint. This is deliberately only object
 * construction — no parsing and no vertex iteration — so it is cheap enough to
 * run on the main thread when a viewer mounts.
 */
export function instantiateModel(blueprint: ModelBlueprint): THREE.Object3D {
  const objects = new Map<number, THREE.Object3D>()
  const textureCache = new Map<SerializedTexture, THREE.Texture>()
  const skinned: { mesh: THREE.SkinnedMesh; skin: SerializedSkin }[] = []

  const materialFor = (
    descriptor: SerializedMaterial | SerializedMaterial[] | null | undefined
  ): THREE.Material | THREE.Material[] | undefined => {
    if (!descriptor) return undefined
    if (Array.isArray(descriptor)) {
      return descriptor.map((entry) => instantiateMaterial(entry, blueprint, textureCache))
    }
    return instantiateMaterial(descriptor, blueprint, textureCache)
  }

  const build = (node: SerializedNode): THREE.Object3D => {
    const geometry = node.geometry ? instantiateGeometry(node.geometry, blueprint.buffers) : null
    const material = materialFor(node.material)
    let object: THREE.Object3D

    switch (node.type) {
      case 'Mesh':
        object = new THREE.Mesh(geometry ?? undefined, material)
        break
      case 'SkinnedMesh':
        object = new THREE.SkinnedMesh(geometry ?? undefined, material)
        if (node.skin) skinned.push({ mesh: object as THREE.SkinnedMesh, skin: node.skin })
        break
      case 'Points':
        object = new THREE.Points(geometry ?? undefined, material)
        break
      case 'LineSegments':
        object = new THREE.LineSegments(geometry ?? undefined, material)
        break
      case 'Line':
        object = new THREE.Line(geometry ?? undefined, material)
        break
      case 'Bone':
        object = new THREE.Bone()
        break
      case 'Group':
        object = new THREE.Group()
        break
      default:
        object = new THREE.Object3D()
        break
    }

    object.name = node.name
    object.position.fromArray(node.position)
    object.quaternion.fromArray(node.quaternion)
    object.scale.fromArray(node.scale)
    object.visible = node.visible
    if (!node.matrixAutoUpdate) {
      object.matrixAutoUpdate = false
      if (node.matrix) {
        object.matrix.fromArray(node.matrix)
        object.matrixWorldNeedsUpdate = true
      }
    }
    objects.set(node.id, object)

    for (const child of node.children) object.add(build(child))
    return object
  }

  const root = build(blueprint.root)
  for (const extra of blueprint.extraNodes) {
    const object = build(extra)
    // A bone outside the visual tree still has to be in a graph that updates
    // its world matrix for the skinning shader.
    root.add(object)
  }

  for (const { mesh, skin } of skinned) {
    const bones = skin.bones
      .map((id) => objects.get(id))
      .filter((bone): bone is THREE.Bone => bone instanceof THREE.Bone)
    if (bones.length === 0) continue
    const inverses = skin.boneInverses.map((entries) => new THREE.Matrix4().fromArray(entries))
    const skeleton = new THREE.Skeleton(bones, inverses)
    mesh.bindMode = skin.bindMode as THREE.SkinnedMesh['bindMode']
    mesh.bindMatrix.fromArray(skin.bindMatrix)
    mesh.bindMatrixInverse.fromArray(skin.bindMatrixInverse)
    mesh.skeleton = skeleton
  }

  return root
}
