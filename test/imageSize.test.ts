import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { readImageSize } from '../src/main/imageSize'
import { fixture, have } from './tools/tree'

const rect = (width: number, height: number) => ({ width, height })

/** The header reader, on a file the fixture tree really has. */
function sizeOf(relative: string) {
  return readImageSize(fs.readFileSync(fixture(relative)))
}

test('a PNG reports its own shape', { skip: !have('images/png.png') }, () => {
  assert.deepEqual(sizeOf('images/png.png'), rect(320, 240))
})

test(
  'a JPEG with an EXIF rotation is reported the way it is drawn',
  { skip: !have('images/jpeg-exif-rotated.jpg') },
  () => {
    // 480×320 on disk, orientation 6 — the pane must reserve a 320×480 box.
    assert.deepEqual(sizeOf('images/jpeg-exif-rotated.jpg'), rect(320, 480))
  }
)

test('a 1×1 PNG is not an empty read', { skip: !have('images/png-1x1.png') }, () => {
  assert.deepEqual(sizeOf('images/png-1x1.png'), rect(1, 1))
})

test('a very wide PNG keeps its width', { skip: !have('images/png-16000-wide.png') }, () => {
  assert.deepEqual(sizeOf('images/png-16000-wide.png'), rect(16000, 120))
})

test(
  'a BMP header is read without decoding the pixels',
  { skip: !have('images/bmp-17mb-downscaled.bmp') },
  () => {
    assert.deepEqual(sizeOf('images/bmp-17mb-downscaled.bmp'), rect(2400, 2400))
  }
)

test('an SVG answers with its width and height', { skip: !have('images/svg.svg') }, () => {
  assert.deepEqual(sizeOf('images/svg.svg'), rect(320, 200))
})

test('an animated GIF is a still shape', { skip: !have('images/gif-animated.gif') }, () => {
  assert.deepEqual(sizeOf('images/gif-animated.gif'), rect(64, 64))
})

test('content that is not an image answers null', { skip: !have('images/broken.png') }, () => {
  assert.equal(sizeOf('images/broken.png'), null)
})

test('an ordinary text file answers null', { skip: !have('code/example.js') }, () => {
  assert.equal(sizeOf('code/example.js'), null)
})

test('an empty buffer answers null', () => {
  assert.equal(readImageSize(Buffer.alloc(0)), null)
})
