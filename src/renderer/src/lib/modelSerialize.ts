import * as THREE from 'three'
import type {
  SerializedArrayRef,
  SerializedAttribute,
  SerializedGeometry,
  SerializedMaterial,
  SerializedNode,
  SerializedScene,
  SerializedSkin,
  SerializedTexture,
  TypedArrayName
} from './modelBlueprint'

/**
 * Turn a parsed three.js scene into the transferable blueprint the renderer
 * rebuilds. Only geometry data, materials and the object tree are needed for
 * the preview; everything is collected here while still on the worker thread.
 */
export function serializeScene(root: THREE.Object3D): SerializedScene {
  const buffers: ArrayBuffer[] = []
  const images: ImageBitmap[] = []
  const bufferIndex = new WeakMap<ArrayBuffer, number>()
  const imageIndex = new WeakMap<object, number>()
  const nodeIds = new Map<THREE.Object3D, number>()
  const extraNodes: THREE.Object3D[] = []
  const textureDescriptors = new Map<THREE.Texture, SerializedTexture>()
  const geometryDescriptors = new Map<THREE.BufferGeometry, SerializedGeometry>()
  const materialDescriptors = new Map<THREE.Material, SerializedMaterial>()

  const assignId = (object: THREE.Object3D): void => {
    if (nodeIds.has(object)) return
    nodeIds.set(object, nodeIds.size)
    for (const child of object.children) assignId(child)
  }
  assignId(root)

  // Skeleton bones are normally part of the scene tree; collect any that are
  // not, so the skinned mesh's skeleton still has a Bone object to follow.
  const collectBones = (object: THREE.Object3D): void => {
    if ((object as THREE.SkinnedMesh).isSkinnedMesh) {
      const skeleton = (object as THREE.SkinnedMesh).skeleton
      for (const bone of skeleton?.bones ?? []) {
        if (!nodeIds.has(bone)) {
          extraNodes.push(bone)
          assignId(bone)
        }
      }
    }
    for (const child of object.children) collectBones(child)
  }
  collectBones(root)

  const typedNameOf = (array: ArrayLike<number>): TypedArrayName => {
    if (array instanceof Float32Array) return 'Float32Array'
    if (array instanceof Float64Array) return 'Float64Array'
    if (array instanceof Int8Array) return 'Int8Array'
    if (array instanceof Uint8ClampedArray) return 'Uint8ClampedArray'
    if (array instanceof Int16Array) return 'Int16Array'
    if (array instanceof Uint16Array) return 'Uint16Array'
    if (array instanceof Int32Array) return 'Int32Array'
    if (array instanceof Uint32Array) return 'Uint32Array'
    return 'Uint8Array'
  }

  const bufferRef = (
    array: ArrayLike<number> & { buffer: ArrayBufferLike; byteOffset: number; length: number }
  ): SerializedArrayRef => {
    const buffer = array.buffer as ArrayBuffer
    let index = bufferIndex.get(buffer)
    if (index === undefined) {
      index = buffers.length
      buffers.push(buffer)
      bufferIndex.set(buffer, index)
    }
    return {
      buffer: index,
      byteOffset: array.byteOffset,
      length: array.length,
      type: typedNameOf(array)
    }
  }

  const serializeAttribute = (attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): SerializedAttribute | null => {
    if ((attribute as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute) {
      const interleaved = attribute as THREE.InterleavedBufferAttribute
      const data = interleaved.data
      return {
        name: interleaved.name,
        ref: bufferRef(data.array),
        itemSize: interleaved.itemSize,
        normalized: interleaved.normalized,
        interleaved: { stride: data.stride, offset: interleaved.offset }
      }
    }
    const normal = attribute as THREE.BufferAttribute
    const array = normal.array as THREE.TypedArray
    return {
      name: normal.name,
      ref: bufferRef(array),
      itemSize: normal.itemSize,
      normalized: normal.normalized,
      interleaved: null
    }
  }

  const serializeGeometry = (geometry: THREE.BufferGeometry): SerializedGeometry => {
    const known = geometryDescriptors.get(geometry)
    if (known) return known

    const attributes: SerializedAttribute[] = []
    for (const [name, attribute] of Object.entries(geometry.attributes)) {
      const serialized = serializeAttribute(attribute as THREE.BufferAttribute)
      if (serialized) attributes.push({ ...serialized, name })
    }

    let index: SerializedAttribute | null = null
    if (geometry.index) index = serializeAttribute(geometry.index)

    if (!geometry.boundingBox) geometry.computeBoundingBox()
    if (!geometry.boundingSphere) geometry.computeBoundingSphere()
    const box = geometry.boundingBox
    const sphere = geometry.boundingSphere

    const descriptor: SerializedGeometry = {
      attributes,
      index,
      groups: geometry.groups.map((group) => ({
        start: group.start,
        count: group.count,
        materialIndex: group.materialIndex
      })),
      boundingBox: box
        ? [box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z]
        : null,
      boundingSphere: sphere ? [sphere.center.x, sphere.center.y, sphere.center.z, sphere.radius] : null,
      drawRange: { start: geometry.drawRange.start, count: geometry.drawRange.count }
    }
    geometryDescriptors.set(geometry, descriptor)
    return descriptor
  }

  const serializeTexture = (texture: THREE.Texture): SerializedTexture | null => {
    const known = textureDescriptors.get(texture)
    if (known) return known
    const image = texture.image as unknown
    if (!image || !(image instanceof ImageBitmap)) return null
    let index = imageIndex.get(image)
    if (index === undefined) {
      index = images.length
      images.push(image)
      imageIndex.set(image, index)
    }
    const descriptor: SerializedTexture = {
      image: index,
      colorSpace: String(texture.colorSpace ?? ''),
      flipY: texture.flipY,
      wrapS: texture.wrapS,
      wrapT: texture.wrapT,
      magFilter: texture.magFilter,
      minFilter: texture.minFilter,
      generateMipmaps: texture.generateMipmaps,
      repeat: [texture.repeat.x, texture.repeat.y],
      offset: [texture.offset.x, texture.offset.y],
      rotation: texture.rotation,
      center: [texture.center.x, texture.center.y],
      channel: texture.channel,
      matrixAutoUpdate: texture.matrixAutoUpdate,
      matrix: [...texture.matrix.elements],
      anisotropy: texture.anisotropy
    }
    textureDescriptors.set(texture, descriptor)
    return descriptor
  }

  const serializeMaterial = (material: THREE.Material): SerializedMaterial => {
    const known = materialDescriptors.get(material)
    if (known) return known
    const source = material as unknown as Record<string, unknown>
    const descriptor: SerializedMaterial = {
      type: material.type,
      name: material.name,
      maps: {}
    }

    const color = source['color']
    if (color && (color as THREE.Color).isColor) {
      descriptor.color = (color as THREE.Color).getHex()
    }
    const emissive = source['emissive']
    if (emissive && (emissive as THREE.Color).isColor) {
      descriptor.emissive = (emissive as THREE.Color).getHex()
    }
    const specular = source['specular']
    if (specular && (specular as THREE.Color).isColor) {
      descriptor.specular = (specular as THREE.Color).getHex()
    }
    const normalScale = source['normalScale']
    if (normalScale && (normalScale as THREE.Vector2).isVector2) {
      const vector = normalScale as THREE.Vector2
      descriptor.normalScale = [vector.x, vector.y]
    }

    const numbers = [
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
      'blending'
    ] as const
    for (const key of numbers) {
      const value = source[key]
      if (typeof value === 'number') descriptor[key] = value
    }
    const booleans = [
      'transparent',
      'depthWrite',
      'depthTest',
      'vertexColors',
      'flatShading',
      'wireframe',
      'visible',
      'sizeAttenuation',
      'premultipliedAlpha'
    ] as const
    for (const key of booleans) {
      const value = source[key]
      if (typeof value === 'boolean') descriptor[key] = value
    }

    for (const key of [
      'map',
      'alphaMap',
      'aoMap',
      'bumpMap',
      'displacementMap',
      'emissiveMap',
      'envMap',
      'lightMap',
      'metalnessMap',
      'normalMap',
      'roughnessMap',
      'specularMap',
      'clearcoatMap',
      'clearcoatNormalMap',
      'clearcoatRoughnessMap',
      'sheenColorMap',
      'sheenRoughnessMap',
      'transmissionMap',
      'thicknessMap'
    ]) {
      const value = source[key]
      if (value && (value as THREE.Texture).isTexture) {
        const serialized = serializeTexture(value as THREE.Texture)
        if (serialized) descriptor.maps[key] = serialized
      }
    }

    materialDescriptors.set(material, descriptor)
    return descriptor
  }

  const serializeNode = (object: THREE.Object3D): SerializedNode => {
    let type: SerializedNode['type'] = 'Object3D'
    if ((object as THREE.Bone).isBone) type = 'Bone'
    else if ((object as THREE.SkinnedMesh).isSkinnedMesh) type = 'SkinnedMesh'
    else if ((object as THREE.Mesh).isMesh) type = 'Mesh'
    else if ((object as THREE.Points).isPoints) type = 'Points'
    else if ((object as THREE.LineSegments).isLineSegments) type = 'LineSegments'
    else if ((object as THREE.Line).isLine) type = 'Line'
    else if ((object as THREE.Group).isGroup) type = 'Group'

    const node: SerializedNode = {
      id: nodeIds.get(object) ?? 0,
      type,
      name: object.name,
      position: [object.position.x, object.position.y, object.position.z],
      quaternion: [object.quaternion.x, object.quaternion.y, object.quaternion.z, object.quaternion.w],
      scale: [object.scale.x, object.scale.y, object.scale.z],
      matrixAutoUpdate: object.matrixAutoUpdate,
      matrix: object.matrixAutoUpdate ? null : [...object.matrix.elements],
      visible: object.visible,
      children: []
    }

    const geometry = (object as THREE.Mesh).geometry
    if (geometry) node.geometry = serializeGeometry(geometry)
    const material = (object as THREE.Mesh).material
    if (material) {
      node.material = Array.isArray(material)
        ? material.map((entry) => serializeMaterial(entry))
        : serializeMaterial(material)
    }

    if ((object as THREE.SkinnedMesh).isSkinnedMesh) {
      const skinned = object as THREE.SkinnedMesh
      const skeleton = skinned.skeleton
      if (skeleton) {
        const skin: SerializedSkin = {
          bones: skeleton.bones.map((bone) => nodeIds.get(bone) ?? -1),
          boneInverses: skeleton.boneInverses.map((inverse) => [...inverse.elements]),
          bindMatrix: [...skinned.bindMatrix.elements],
          bindMatrixInverse: [...skinned.bindMatrixInverse.elements],
          bindMode: skinned.bindMode
        }
        node.skin = skin
      }
    }

    node.children = object.children.map(serializeNode)
    return node
  }

  const serializedRoot = serializeNode(root)
  const serializedExtras = extraNodes.map(serializeNode)
  return {
    root: serializedRoot,
    extraNodes: serializedExtras,
    buffers,
    images
  }
}
