/* Copyright(C) 2021-2026, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * skip-disabled-devices.spec.ts: devices with enabled: false must not be published
 */

import { describe, expect, it, vi } from 'vitest'

import { SwitchBotHAPPlatform } from '../../src/SwitchBotHAPPlatform.js'
import { SwitchBotMatterPlatform } from '../../src/SwitchBotMatterPlatform.js'

vi.mock('../../src/deviceFactory.js', () => ({
  createDevice: vi.fn(async (opts: any) => ({
    instance: { opts },
    createAccessory: async () => ({
      name: opts.name,
      services: [],
    }),
    protocol: 'hap',
  })),
}))

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}

const enabled = {
  deviceId: 'AABBCCDDEEFF',
  configDeviceType: 'Plug Mini (JP)',
  configDeviceName: 'Plug',
}
const disabled = {
  deviceId: '112233445566',
  configDeviceType: 'Hub 2',
  configDeviceName: 'Hub',
  enabled: false,
}

function hapPlatform() {
  const api = {
    hap: {
      uuid: {
        generate: (id: string) => `uuid-${id}`,
      },
      Service: {
        AccessoryInformation: { UUID: 'info' },
      },
    },
    platformAccessory: class {
      context: any = {}
      constructor(public displayName: string, public UUID: string) {}
    },
    registerPlatformAccessories: vi.fn(),
    unregisterPlatformAccessories: vi.fn(),
    updatePlatformAccessories: vi.fn(),
  }
  const platform = Object.create(SwitchBotHAPPlatform.prototype) as any
  platform.api = api
  platform.log = log
  platform.config = {
    devices: [enabled, disabled],
    log,
    _client: {},
  }
  platform.accessories = new Map()
  platform.devices = []
  platform.hapPushTargets = new Map()
  platform.lastConfigHash = ''
  return { platform, api }
}

function matterPlatform() {
  const api = {
    matter: {
      uuid: {
        generate: (id: string) => `uuid-${id}`,
      },
      registerPlatformAccessories: vi.fn(async () => {}),
      unregisterPlatformAccessories: vi.fn(async () => {}),
    },
  }
  const platform = Object.create(SwitchBotMatterPlatform.prototype) as any
  platform.api = api
  platform.log = log
  platform.config = {
    devices: [enabled, disabled],
    log,
    _client: {},
  }
  platform.accessories = new Map()
  platform.devices = []
  platform.registeredMatterUUIDs = new Set()
  platform.lastConfigHash = ''
  return { platform, api }
}

describe('disabled devices are not published', () => {
  it('does not create a HAP accessory for a device with enabled: false', async () => {
    const { platform, api } = hapPlatform()
    await platform.loadDevices()
    const ids = api.registerPlatformAccessories.mock.calls.flatMap((call: any[]) => call[2].map((a: any) => a.context.deviceId))
    expect(ids).toEqual([enabled.deviceId])
    expect(ids).not.toContain(disabled.deviceId)
  })

  it('unregisters a cached HAP accessory when the device is disabled', async () => {
    const { platform, api } = hapPlatform()
    const cached = {
      context: { deviceId: disabled.deviceId },
    }
    platform.accessories.set('uuid-cached', cached)
    await platform.loadDevices()
    expect(api.unregisterPlatformAccessories).toHaveBeenCalledOnce()
    expect(api.unregisterPlatformAccessories.mock.calls[0][2]).toEqual([cached])
    expect(platform.accessories.has('uuid-cached')).toBe(false)
    expect(log.info).toHaveBeenCalledWith('Unregistered 1 disabled accessory(ies)')
  })

  it('reloads and unregisters a HAP accessory when enabled is turned off', async () => {
    const { platform, api } = hapPlatform()
    platform.config.devices = [
      { ...enabled },
    ]
    platform.lastConfigHash = platform.getConfigHash()
    const cached = {
      context: { deviceId: enabled.deviceId },
    }
    platform.accessories.set('uuid-enabled', cached)
    platform.devices = [
      { id: enabled.deviceId },
    ]
    platform.config.devices[0].enabled = false
    await platform.checkAndReloadDevices()
    expect(api.unregisterPlatformAccessories).toHaveBeenCalledOnce()
    expect(platform.accessories.has('uuid-enabled')).toBe(false)
  })

  it('includes enabled in the config hash so toggling it reloads', () => {
    const { platform } = hapPlatform()
    platform.config.devices = [
      { ...enabled },
    ]
    const before = platform.getConfigHash()
    platform.config.devices[0].enabled = false
    expect(platform.getConfigHash()).not.toBe(before)
  })

  it('unregisters a cached Matter accessory when the device is disabled', async () => {
    const { platform, api } = matterPlatform()
    const cached = {
      context: { deviceId: disabled.deviceId },
    }
    platform.accessories.set('uuid-cached', cached)
    await platform.loadDevices()
    expect(api.matter.unregisterPlatformAccessories).toHaveBeenCalledOnce()
    expect(platform.accessories.has('uuid-cached')).toBe(false)
    expect(log.info).toHaveBeenCalledWith('Unregistered 1 disabled Matter accessory(ies)')
  })
})
