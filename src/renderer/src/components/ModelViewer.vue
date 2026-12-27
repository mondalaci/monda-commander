<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { instantiateModel, type ModelBlueprint } from '@renderer/lib/modelBlueprint'

/**
 * A 3D model drawn in a canvas — the panes' one way of showing a mesh, used both
 * as the footer thumbnail and as the display. The bytes were parsed off the main
 * thread into a blueprint (`lib/model.ts`), so mounting only wraps the arrays in
 * three.js objects; it centres the model, frames the camera on it, and lights it.
 *
 * Both turn on their own, so a still frame reads as a solid rather than as a
 * silhouette. The display also hands the pointer to orbit controls, which take
 * the turning over the moment they are grabbed — from then on the drag turns the
 * model and the wheel zooms it. The component owns its own WebGL context and gives
 * it back on unmount, so stepping the cursor across a folder of models does not
 * exhaust the browser's contexts. While its `model` prop changes — the display
 * stepping from one model to the next — the same context stays up and only the
 * scene's object is swapped, so there is no blank context-creation frame between
 * them.
 */
const props = defineProps<{
  model: ModelBlueprint
  /** Whether the model can be turned with the pointer. A thumbnail is not. */
  interactive?: boolean
}>()

const emit = defineEmits<{ ready: []; error: [] }>()

const canvas = ref<HTMLCanvasElement | null>(null)

let renderer: THREE.WebGLRenderer | null = null
let scene: THREE.Scene | null = null
let camera: THREE.PerspectiveCamera | null = null
let controls: OrbitControls | null = null
/** The model's holder, which the thumbnail turns about its own centre. */
let pivot: THREE.Group | null = null
let observer: ResizeObserver | null = null
let frame = 0
/** When the last frame was drawn, for the thumbnail's own modest rate. */
let lastDraw = 0
/** When the last frame ran, for the elapsed time the controls advance by. */
let lastTick = 0
let disposed = false
let announced = false
/** The object currently in `pivot`, so a model swap can let it go. */
let active: THREE.Object3D | null = null

/** The bounding-sphere radius and camera distance, kept for the controls' limits. */
let radius = 1
let distance = 3

function render(): void {
  if (renderer && scene && camera) renderer.render(scene, camera)
}

/**
 * Centre the model on its own bounding box and pull the camera back to frame it,
 * along a three-quarter direction so the shape reads in depth rather than flat.
 */
function fit(object: THREE.Object3D): void {
  const cam = camera
  if (!cam) return

  const box = new THREE.Box3().setFromObject(object)
  const size = box.getSize(new THREE.Vector3())
  const center = box.getCenter(new THREE.Vector3())
  // The model's centre moves to the pivot's origin, so a rotation turns it in
  // place rather than swinging it around the file's own origin.
  object.position.sub(center)

  radius = Math.max(size.length() * 0.5, 1e-4)
  distance = (radius / Math.sin((cam.fov * Math.PI) / 360)) * 1.15

  cam.position.copy(new THREE.Vector3(1, 0.72, 1).normalize().multiplyScalar(distance))
  cam.near = Math.max(radius / 100, distance / 1000)
  cam.far = distance * 10 + radius * 2
  cam.lookAt(0, 0, 0)
  cam.updateProjectionMatrix()
}

/**
 * A middle press on the canvas is a pan, and nothing else the browser reads into
 * that button is wanted. On X11 it offers the primary-selection *paste*, which
 * Chromium aims at whatever holds the keyboard — the command line, in this app — so
 * a pan would type the selection into the shell. The press, the release and the
 * click the release turns into are all called off, as the PDF's own middle drag
 * does for its scroll box; the controls listen for *pointer* events, so none of it
 * is the drag.
 */
function onCanvasMiddleButton(event: MouseEvent): void {
  if (props.interactive && event.button === 1) event.preventDefault()
}

function resize(): void {
  const el = canvas.value
  if (!el || !renderer || !camera) return

  const width = Math.max(1, el.clientWidth)
  const height = Math.max(1, el.clientHeight)
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.setSize(width, height, false)
  camera.aspect = width / height
  camera.updateProjectionMatrix()
  render()

  // The display is revealed off this element's box, so it is announced only once
  // it has one: a hidden box (the footer before its strip is tall) measures zero,
  // and the ResizeObserver calls this again when it is shown.
  if (!announced && el.clientWidth > 0 && el.clientHeight > 0) {
    announced = true
    emit('ready')
  }
}

/**
 * How often the *thumbnail* is redrawn — ~40fps. It is ambient: a slow turn in a
 * 64px box reads the same a few frames apart as it does at the monitor's rate,
 * and a full-rate redraw of a box the pointer is merely resting on is GPU spent
 * for nothing. The display is not throttled: it is being watched and handled, so
 * it is drawn every frame the compositor offers.
 */
const FRAME_MS = 1000 / 40

/**
 * How fast an enlarged model turns on its own, before it is handled. OrbitControls
 * reads the speed as `60 / speed` seconds per orbit (the default 2 is half a
 * minute round), so 5 is a turn every ~12 seconds — near the thumbnail's pace, and
 * frame-rate independent because the loop hands `update` the elapsed time.
 */
const AUTO_ROTATE_SPEED = 5

function tick(now: number): void {
  frame = requestAnimationFrame(tick)

  if (controls) {
    // The display is watched and handled, so it is drawn at the rate the
    // compositor offers — the monitor's own, not a cap of ours — but only when
    // the camera actually moved: a drag, the damping settling, the slow turn.
    // What moves it is not necessarily this call: the controls apply a wheel's
    // dolly inside their own event, so the render is hung on their `change` rather
    // than on what this update returns (see `setup`). This is still what drives
    // the slow turn and the damping. The elapsed time is capped so a frame the
    // window was away for does not spin the model round in one step.
    const elapsed = lastTick === 0 ? 0 : Math.min((now - lastTick) / 1000, 0.1)
    lastTick = now
    controls.update(elapsed)
    return
  }

  if (!pivot) return

  // The thumbnail's own rate, and the turn measured from the last *draw* rather
  // than the last frame, so the slow turn is the same however often it is drawn.
  const sinceDraw = Math.min(now - lastDraw, 100)
  if (sinceDraw < FRAME_MS) return
  lastDraw = now
  pivot.rotation.y += (sinceDraw / 1000) * 0.55
  render()
}

function disposeObject(object: THREE.Object3D | null): void {
  if (!object) return
  object.traverse((node) => {
    const mesh = node as THREE.Mesh
    if (mesh.geometry) mesh.geometry.dispose()
    const material = mesh.material
    const materials = Array.isArray(material) ? material : material ? [material] : []
    for (const entry of materials) {
      for (const value of Object.values(entry)) {
        if (value && (value as THREE.Texture).isTexture) (value as THREE.Texture).dispose()
      }
      entry.dispose()
    }
  })
}

/** Put one blueprint into the live scene, replacing whatever was shown before. */
function applyModel(model: ModelBlueprint): boolean {
  if (!scene || !camera) return false
  let next: THREE.Object3D
  try {
    next = instantiateModel(model)
  } catch {
    if (!disposed) emit('error')
    return false
  }
  if (disposed || !scene) return false

  if (active && pivot) {
    pivot.remove(active)
    disposeObject(active)
  }
  fit(next)
  if (!pivot) {
    pivot = new THREE.Group()
    scene.add(pivot)
  }
  pivot.rotation.y = 0
  pivot.add(next)
  active = next

  if (controls) {
    controls.maxTargetRadius = radius
    controls.minDistance = radius * 0.35
    controls.maxDistance = distance * 6
    controls.target.set(0, 0, 0)
    controls.autoRotate = true
    controls.update()
  }
  render()
  return true
}

function setup(): void {
  const el = canvas.value
  if (!el) return

  try {
    renderer = new THREE.WebGLRenderer({ canvas: el, antialias: true, alpha: true })
  } catch {
    emit('error')
    return
  }
  renderer.setClearColor(0x000000, 0)

  scene = new THREE.Scene()
  camera = new THREE.PerspectiveCamera(45, 1, 0.1, 1000)

  // A cool sky over a dark ground and two directional lights: enough to read a
  // surface's curvature from the shading alone, which is what a bare mesh is.
  scene.add(new THREE.HemisphereLight(0xffffff, 0x3a4249, 1.6))
  const key = new THREE.DirectionalLight(0xffffff, 2.1)
  key.position.set(1, 1.4, 0.8)
  scene.add(key)
  const fill = new THREE.DirectionalLight(0xffffff, 0.7)
  fill.position.set(-1, -0.6, -1)
  scene.add(fill)

  if (!applyModel(props.model)) {
    renderer.dispose()
    renderer.forceContextLoss()
    renderer = null
    scene = null
    camera = null
    return
  }

  if (props.interactive) {
    controls = new OrbitControls(camera, el)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.rotateSpeed = 0.9
    controls.zoomSpeed = 0.9
    // Panning is the middle button's, exactly as it is for a PDF document — the
    // same drag pans either. The controls' own default puts pan on the *right*
    // button, which is not theirs to take here: on the display the right button is
    // its own gesture (a quick right-click leaves the mode), so it is left unbound
    // and the left button goes on turning the model. The focus is held within the
    // model's own size, so a drag can move it about but not lose it off the edge of
    // the box with no way back.
    controls.enablePan = true
    controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: null }
    controls.maxTargetRadius = radius
    controls.minDistance = radius * 0.35
    controls.maxDistance = distance * 6
    controls.target.set(0, 0, 0)

    // An enlarged model turns on its own too, so it reads as a solid the way the
    // thumbnail does rather than as a still, and hands the turning over the
    // moment the pointer takes it — from then on the drag and the wheel own it.
    controls.autoRotate = true
    controls.autoRotateSpeed = AUTO_ROTATE_SPEED
    controls.addEventListener('start', () => {
      if (controls) controls.autoRotate = false
    })

    // Whatever moves the camera is drawn. A drag's rotation is applied by the
    // tick's own update, but a wheel's dolly is applied by the controls *inside
    // their event*, so a render keyed to the tick's update return misses it: the
    // camera dollies, the picture does not follow, and the accumulated zoom only
    // appears when the next drag happens to draw it. The change is the one report
    // both routes make.
    controls.addEventListener('change', render)

    controls.update()
  }

  observer = new ResizeObserver(resize)
  observer.observe(el)
  resize()
  frame = requestAnimationFrame(tick)
}

watch(
  () => props.model,
  (model) => {
    if (!renderer || !scene || !camera || !pivot || disposed) return
    if (!applyModel(model)) return
    resize()
    emit('ready')
  }
)

onMounted(() => {
  setup()
})

onBeforeUnmount(() => {
  disposed = true
  cancelAnimationFrame(frame)
  observer?.disconnect()
  observer = null
  controls?.dispose()
  controls = null

  disposeObject(active)
  active = null

  renderer?.dispose()
  // Give the context back rather than waiting for the next mount to push the
  // browser's context limit over: a folder of models is stepped through quickly.
  renderer?.forceContextLoss()
  renderer = null
  scene = null
  camera = null
  pivot = null
})
</script>

<template>
  <canvas
    ref="canvas"
    class="block h-full w-full"
    @mousedown="onCanvasMiddleButton"
    @mouseup="onCanvasMiddleButton"
    @auxclick="onCanvasMiddleButton"
  />
</template>
