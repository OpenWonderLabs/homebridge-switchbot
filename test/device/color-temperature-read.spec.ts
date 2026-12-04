/* Copyright(C) 2021-2026, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * color-temperature-read.spec.ts: lights read color temperature in mireds, whatever unit the device reports
 */

import { describe, expect, it, vi } from 'vitest'

import { toKelvin, toMireds } from '../../src/deviceCommandMapper.js'
import { createDevice } from '../../src/deviceFactory.js'
import { GenericDevice, LightDevice } from '../../src/devices/genericDevice.js'

const log: any = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  success: vi.fn(),
}

function lightWith(state: any, Type: typeof GenericDevice = LightDevice) {
  const device = new Type({
    id: 'light1',
    type: 'light',
    name: 'Light',
    log,
  }, { log } as any)
  device.getState = async () => state
  return device
}

async function hapMireds(device: GenericDevice) {
  const service = device.createHAPAccessory({}).services.find((s: any) => s.type === 'Lightbulb')
  return service.characteristics.ColorTemperature.get()
}

async function matterMireds(device: GenericDevice) {
  const accessory = await device.createMatterAccessory({})
  const color = accessory.clusters.find((c: any) => c.type === 'ColorControl')
  return Promise.all(
    ['colorTemperature', '7']
      .map(key => color.attributes[key])
      .filter(Boolean)
      .map((attribute: any) => attribute.read()),
  )
}

describe('toMireds', () => {
  it('converts kelvin to mireds', () => {
    expect(toMireds(4425)).toBe(226)
    expect(toMireds(2700)).toBe(370)
    expect(toMireds(6500)).toBe(154)
  })

  it('passes mireds through', () => {
    expect(toMireds(250)).toBe(250)
    expect(toMireds(400)).toBe(400)
  })

  it('keeps the result inside the HomeKit range', () => {
    expect(toMireds(10000)).toBe(153)
    expect(toMireds(1500)).toBe(500)
    expect(toMireds(100)).toBe(153)
    expect(toMireds(900)).toBe(500)
  })

  it('round-trips with toKelvin', () => {
    expect(toMireds(toKelvin(300))).toBe(300)
  })
})

describe('light color temperature read', () => {
  it('converts a kelvin reading to mireds over HAP', async () => {
    expect(await hapMireds(lightWith({ colorTemperature: 4425 }))).toBe(226)
  })

  it('keeps a mired reading over HAP', async () => {
    expect(await hapMireds(lightWith({ colorTemperature: 250 }))).toBe(250)
    expect(await hapMireds(lightWith({ color_temp: 300 }))).toBe(300)
  })

  it('converts the kelvin field over HAP', async () => {
    expect(await hapMireds(lightWith({ kelvin: 4000 }))).toBe(250)
  })

  it('stays inside the HAP characteristic range', async () => {
    expect(await hapMireds(lightWith({ colorTemperature: 6500 }))).toBeLessThanOrEqual(500)
    expect(await hapMireds(lightWith({ colorTemperature: 9000 }))).toBeGreaterThanOrEqual(153)
  })

  it('falls back to 400 without a reading over HAP', async () => {
    expect(await hapMireds(lightWith({ on: true }))).toBe(400)
  })

  it('converts a kelvin reading to mireds over Matter', async () => {
    const values = await matterMireds(lightWith({ on: true, brightness: 50, colorTemperature: 4425 }))
    expect(values.length).toBeGreaterThan(0)
    expect(values.every(v => v === 226)).toBe(true)
  })

  it('converts the kelvin field over Matter', async () => {
    const values = await matterMireds(lightWith({
      on: true,
      hue: 0,
      saturation: 0,
      kelvin: 4000,
    }, GenericDevice))
    expect(values.length).toBeGreaterThan(0)
    expect(values.every(v => v === 250)).toBe(true)
  })

  it.each([
    'ceiling light',
    'ceiling light pro',
    'color bulb',
    'strip light',
    'rgbicww strip light',
  ])(
    'a %s reads kelvin as mireds',
    async (type) => {
      const { instance } = await createDevice({
        id: 'light1',
        type,
        name: 'Light',
        log,
      } as any, { logger: log, _client: {} } as any, false)
      instance.getState = async () => ({ on: true, colorTemperature: 4425 })
      expect(await hapMireds(instance)).toBe(226)
    },
  )
})
