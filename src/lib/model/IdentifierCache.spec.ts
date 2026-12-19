import crypto from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { failWrites, storedText } from '../../test-utils/storeFixtures.js'
import { HAPStorage } from './HAPStorage.js'
import { IdentifierCache } from './IdentifierCache.js'

function createIdentifierCache(username = 'username') {
  return new IdentifierCache(username)
}

describe('IdentifierCache', () => {
  describe('#startTrackingUsage()', () => {
    it ('creates a cache to track usage and expiring keys', () => {
      const identifierCache = createIdentifierCache()

      expect(identifierCache._usedCache).toBeNull()
      identifierCache.startTrackingUsage()
      expect(identifierCache._usedCache).toEqual({})
    })
  })

  describe('#stopTrackingUsageAndExpireUnused()', () => {
    it ('creates a cache to track usage and expiring keys', () => {
      const identifierCache = createIdentifierCache()

      expect(identifierCache._usedCache).toBeNull()
      identifierCache.startTrackingUsage()
      expect(identifierCache._usedCache).toEqual({})
      identifierCache.stopTrackingUsageAndExpireUnused()
      expect(identifierCache._usedCache).toBeNull()
    })
  })

  describe('accessory ids', () => {
    it('should not hand out the id of a removed accessory again after a pass without accessories', () => {
      const identifierCache = createIdentifierCache()

      identifierCache.startTrackingUsage()
      expect(identifierCache.getAID('first')).toBe(2)
      expect(identifierCache.getAID('second')).toBe(3)
      identifierCache.stopTrackingUsageAndExpireUnused()

      // both accessories were removed from the bridge
      identifierCache.startTrackingUsage()
      identifierCache.stopTrackingUsageAndExpireUnused()

      identifierCache.startTrackingUsage()
      expect(identifierCache.getAID('third')).toBe(4)
      identifierCache.stopTrackingUsageAndExpireUnused()
    })
  })

  describe('#getCache()', () => {
    it ('retrieves an item from the cache', () => {
      const identifierCache = createIdentifierCache()

      const VALUE = 1
      identifierCache.setCache('foo', VALUE)

      expect(identifierCache.getCache('foo')).toEqual(VALUE)
    })

    it ('returns undefined if an item is not found in the cache', () => {
      const identifierCache = createIdentifierCache()

      expect(identifierCache.getCache('foo')).toBeUndefined()
    })
  })

  describe('#setCache()', () => {
    it ('overwrites an existing item in the cache', () => {
      const identifierCache = createIdentifierCache()

      const VALUE = 2
      identifierCache.setCache('foo', 1)
      identifierCache.setCache('foo', VALUE)

      expect(identifierCache.getCache('foo')).toEqual(VALUE)
    })
  })

  describe('#getAID()', () => {
    it('creates an entry in the cache if the key is not found', () => {
      const identifierCache = createIdentifierCache()

      const result = identifierCache.getAID('00')
      expect(result).toEqual(2)
    })
  })

  describe('#getIID()', () => {
    it('creates an entry in the cache if the key is not found', () => {
      const identifierCache = createIdentifierCache()

      const result = identifierCache.getIID('00', '11', 'subtype', '99')
      expect(result).toEqual(2)
    })

    it('creates an entry in the cache if the key is not found, without a characteristic UUID', () => {
      const identifierCache = createIdentifierCache()

      const result = identifierCache.getIID('00', '11', 'subtype')
      expect(result).toEqual(2)
    })

    it('creates an entry in the cache if the key is not found, without a service subtype or characteristic UUID', () => {
      const identifierCache = createIdentifierCache()

      const result = identifierCache.getIID('00', '11')
      expect(result).toEqual(2)
    })

    it('writes each ID under the key existing installs hold: the accessory and the service, then the subtype and the characteristic where given', () => {
      const identifierCache = createIdentifierCache()

      identifierCache.getIID('00', '11')
      identifierCache.getIID('00', '11', 'subtype')
      identifierCache.getIID('00', '11', 'subtype', '99')
      identifierCache.getIID('00', '11', undefined, '99')

      expect(Object.keys(identifierCache._cache).filter(key => !key.endsWith('nextIID'))).toEqual([
        '00|11',
        '00|11|subtype',
        '00|11|subtype|99',
        '00|11|99',
      ])
    })
  })

  describe('#holdsService()', () => {
    it('answers the key getIID writes for an accessory\'s service with no subtype, and that accessory\'s alone', () => {
      const identifierCache = createIdentifierCache()

      expect(identifierCache.holdsService('00', '11')).toBe(false)

      identifierCache.getIID('00', '11')

      expect(identifierCache.holdsService('00', '11')).toBe(true)
      expect(identifierCache.holdsService('01', '11')).toBe(false)
    })

    it('answers nothing for the keys of a service with a subtype and of its characteristic', () => {
      const identifierCache = createIdentifierCache()

      identifierCache.getIID('00', '11', 'subtype')
      identifierCache.getIID('00', '11', 'subtype', '99')

      expect(identifierCache.holdsService('00', '11')).toBe(false)
    })

    it('marks nothing used inside a pass, which expires the key it read', () => {
      const identifierCache = createIdentifierCache()

      identifierCache.getIID('00', '11')
      identifierCache.startTrackingUsage()

      expect(identifierCache.holdsService('00', '11')).toBe(true)

      identifierCache.stopTrackingUsageAndExpireUnused()

      expect(identifierCache.holdsService('00', '11')).toBe(false)
    })
  })

  describe('#save()', () => {
    it('persists the cache to file storage', () => {
      const identifierCache = createIdentifierCache()
      identifierCache.setCache('foo', 1)
      identifierCache.save()

      const saved = HAPStorage.storage().getItem(IdentifierCache.persistKey(identifierCache.username))
      expect(saved).toEqual({
        cache: { foo: 1 },
      })
    })
  })

  describe('#save() without a change', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    function spyOnSaveWork() {
      return {
        setItem: vi.spyOn(HAPStorage.storage(), 'setItem'),
        stringify: vi.spyOn(JSON, 'stringify'),
        createHash: vi.spyOn(crypto, 'createHash'),
      }
    }

    it('does not look at the whole cache again when nothing changed', () => {
      const identifierCache = createIdentifierCache('unchanged')
      identifierCache.getAID('accessory')
      identifierCache.save()

      const spies = spyOnSaveWork()
      // a pass which hands out the ids it handed out before
      identifierCache.startTrackingUsage()
      identifierCache.getAID('accessory')
      identifierCache.setCache('accessory', identifierCache.getCache('accessory'))
      identifierCache.stopTrackingUsageAndExpireUnused()
      identifierCache.save()

      expect(spies.setItem).not.toHaveBeenCalled()
      expect(spies.stringify).not.toHaveBeenCalled()
      expect(spies.createHash).not.toHaveBeenCalled()
    })

    it('does not write a cache again which was just loaded', () => {
      const identifierCache = createIdentifierCache('loaded')
      identifierCache.getAID('accessory')
      identifierCache.save()
      const loaded = IdentifierCache.load('loaded')!

      const spies = spyOnSaveWork()
      loaded.save()

      expect(spies.setItem).not.toHaveBeenCalled()
      expect(spies.stringify).not.toHaveBeenCalled()
    })

    it('still saves after a new id was handed out', async () => {
      const identifierCache = createIdentifierCache('changed')
      identifierCache.getAID('accessory')
      identifierCache.save()

      const spies = spyOnSaveWork()
      identifierCache.getAID('other accessory')
      await identifierCache.save()

      expect(spies.setItem).toHaveBeenCalledTimes(1)
      // the file holds the new id, which the store's memory alone would not prove
      expect(JSON.parse(storedText(IdentifierCache.persistKey('changed'))!)).toEqual({
        cache: { 'accessory': 2, 'other accessory': 3, '|nextAID': 4 },
      })
    })

    it('tries a failed save nobody waits on again at the same unchanged save, which answers the retried write', async () => {
      const identifierCache = createIdentifierCache('retried')
      const key = IdentifierCache.persistKey('retried')
      let failing: ReturnType<typeof failWrites> | undefined

      try {
        try {
          failing = failWrites(key, 'ENOSPC')
          identifierCache.getAID('accessory')
          void identifierCache.save()
          await HAPStorage.storage().idle()
          expect(storedText(key)).toBeUndefined()
        } finally {
          failing?.restore()
        }

        // The cache holds no change since its last save, which leaves the same save made again unchanged: it answers the record's retried write.
        await identifierCache.save()

        expect(failing!.attempts()).toBe(1)
        expect(JSON.parse(storedText(key)!)).toEqual({
          cache: { 'accessory': 2, '|nextAID': 3 },
        })
      } finally {
        await HAPStorage.storage().settled(key)
      }
    })

    it('still saves after an unused id expired', () => {
      const identifierCache = createIdentifierCache('expired')
      identifierCache.getAID('accessory')
      identifierCache.getAID('other accessory')
      identifierCache.save()

      const spies = spyOnSaveWork()
      identifierCache.startTrackingUsage()
      identifierCache.getAID('accessory')
      identifierCache.stopTrackingUsageAndExpireUnused()
      identifierCache.save()

      expect(spies.setItem).toHaveBeenCalledTimes(1)
      expect(IdentifierCache.load('expired')!._cache).toEqual({ 'accessory': 2, '|nextAID': 4 })
    })
  })

  describe('#remove()', () => {
    it('removes the cache from file storage', () => {
      const identifierCache = createIdentifierCache()
      identifierCache.save()
      expect(HAPStorage.storage().getItem(IdentifierCache.persistKey(identifierCache.username))).toBeDefined()

      IdentifierCache.remove(identifierCache.username)

      expect(HAPStorage.storage().getItem(IdentifierCache.persistKey(identifierCache.username))).toBeUndefined()
    })
  })

  describe('persistKey()', () => {
    it('returns a correctly formatted key for persistence', () => {
      const key = IdentifierCache.persistKey('username')
      expect(key).toEqual('IdentifierCache.USERNAME.json')
    })
  })
})
