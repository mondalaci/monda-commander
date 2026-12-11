import assert from 'node:assert/strict'
import test from 'node:test'
import { videoCodecOf } from '../src/main/videoCodec'
import {
  codecNeedsTranscode,
  needsTranscode,
  videoCodecSniffable,
  videoMimeFor
} from '../src/shared/video'
import { fixture, have } from './tools/tree'

test('a HEVC stream is named, and is one Chromium cannot decode', {
  skip: !have('media/hevc-needs-transcode.mp4')
}, async () => {
  const codec = await videoCodecOf(fixture('media/hevc-needs-transcode.mp4'))
  assert.equal(codec, 'hvc1')
  assert.equal(codecNeedsTranscode(codec), true)
})

test('an HEVC .mov is sniffed too — a camera writes one', {
  skip: !have('media/hevc-needs-transcode.mov')
}, async () => {
  const codec = await videoCodecOf(fixture('media/hevc-needs-transcode.mov'))
  assert.equal(codec, 'hvc1')
  assert.equal(codecNeedsTranscode(codec), true)
})

test('AV1 and H.264 are the decodable case', { skip: !have('media/av1-decodable.mp4') }, async () => {
  const av1 = await videoCodecOf(fixture('media/av1-decodable.mp4'))
  assert.equal(av1, 'av01')
  assert.equal(codecNeedsTranscode(av1), false)
})

test('H.264 in a .mov answers with its sample entry', {
  skip: !have('media/h264-decodable.mov')
}, async () => {
  const codec = await videoCodecOf(fixture('media/h264-decodable.mov'))
  assert.equal(codec, 'avc1')
  assert.equal(codecNeedsTranscode(codec), false)
})

test('a container the sniff does not walk answers null rather than guessing', {
  skip: !have('media/vp9-decodable.webm')
}, async () => {
  assert.equal(await videoCodecOf(fixture('media/vp9-decodable.webm')), null)
})

test('a file that is not a video answers null', { skip: !have('code/example.js') }, async () => {
  assert.equal(await videoCodecOf(fixture('code/example.js')), null)
})

test('only the ISOBMFF containers are sniffed', () => {
  assert.equal(videoCodecSniffable('a.MOV'), true)
  assert.equal(videoCodecSniffable('a.m4v'), true)
  assert.equal(videoCodecSniffable('a.webm'), false)
  assert.equal(videoCodecSniffable('a'), false)
})

test('a transcode extension is not the same question as a codec', () => {
  assert.equal(needsTranscode('clip.avi'), true)
  assert.equal(needsTranscode('clip.mp4'), false)
  assert.equal(needsTranscode('notes.txt'), false)
})

test('a .mov is served as mp4, because that is what Chromium advertises', () => {
  assert.equal(videoMimeFor('clip.mov'), 'video/mp4')
  assert.equal(videoMimeFor('clip.webm'), 'video/webm')
  assert.equal(videoMimeFor('clip.avi'), null)
})

test('a codec this cannot name leaves the file as it was', () => {
  assert.equal(codecNeedsTranscode(null), false)
})
