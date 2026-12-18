import assert from 'node:assert'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { Access, Formats, Units } from '../Characteristic.js'
import { errorMessage } from '../util/errors.js'
import { toLongForm } from '../util/uuid.js'
import {
  CharacteristicClassAdditions,
  CharacteristicDeprecatedNames,
  CharacteristicHidden,
  CharacteristicManualAdditions,
  CharacteristicManualOverlaps,
  CharacteristicNameOverrides,
  CharacteristicOverriding,
  CharacteristicSinceInformation,
  CharacteristicValidValuesOverride,
  ServiceCharacteristicConfigurationOverrides,
  ServiceDeprecatedNames,
  ServiceManualAdditions,
  ServiceManualOverlaps,
  ServiceNameOverrides,
  ServiceSinceInformation,
} from './generator-configuration.js'
import { generatorSpans } from './generator-spans.js'

import './CharacteristicDefinitions.js'

const USAGE = `Usage: npm run generate-definitions -- -s <path> [-m <path>] [-f]

  -s, --simulator <path>  The path to the HomeKit Accessory Simulator app. Required.
  -m, --metadata <path>   The path to the plain-metadata.config file. Defaults to the one macOS installs.
  -f, --force             Generate even when the metadata is older than the generated definitions.
  -h, --help              Print this help.`

function exitWithUsage(reason: string): never {
  console.warn(`${reason}\n\n${USAGE}`)
  process.exit(1)
}

interface CommandLineOptions {
  force?: boolean
  help?: boolean
  metadata: string
  simulator?: string
}

function parseCommandLine(): CommandLineOptions {
  try {
    return parseArgs({
      options: {
        force: { short: 'f', type: 'boolean' },
        help: { short: 'h', type: 'boolean' },
        metadata: { default: '/System/Library/PrivateFrameworks/HomeKitDaemon.framework/Resources/plain-metadata.config', short: 'm', type: 'string' },
        simulator: { short: 's', type: 'string' },
      },
      strict: true,
    }).values
  } catch (error) {
    exitWithUsage(errorMessage(error))
  }
}

const options = parseCommandLine()

if (options.help) {
  console.log(USAGE)
  process.exit(0)
}
if (options.simulator === undefined) {
  exitWithUsage('The -s, --simulator option is required.')
}

const metadataFile: string = options.metadata
const simulator: string = options.simulator
if (!fs.existsSync(metadataFile)) {
  console.warn(`The metadata file at '${metadataFile}' does not exist!`)
  process.exit(1)
}
if (!fs.existsSync(simulator)) {
  console.warn(`The simulator app directory '${simulator}' does not exist!`)
  process.exit(1)
}

const defaultPlist: string = path.resolve(simulator, 'Contents/Frameworks/HAPAccessoryKit.framework/Resources/default.metadata.plist')
const defaultMfiPlist: string = path.resolve(simulator, 'Contents/Frameworks/HAPAccessoryKit.framework/Resources/default_mfi.metadata.plist')

interface CharacteristicDefinition {
  DefaultDescription: string
  Format: string
  LocalizationKey: string
  Properties: number
  ShortUUID: string
  MaxValue?: number
  MinValue?: number
  MaxLength?: number
  // MinLength is another property present on the SerialNumber characteristic. Though we already have a special check for that
  StepValue?: number
  Units?: string
}

interface SimulatorCharacteristicDefinition {
  UUID: string
  Name: string
  Format: string
  Constraints?: Constraints
  Permissions: string[] // stuff like "securedRead", "securedWrite", "writeResponse" or "timedWrite"
  Properties: string[] // stuff like "read", "write", "cnotify", "uncnotify"
}

interface Constraints {
  StepValue?: number
  MaximumValue?: number
  MinimumValue?: number
  ValidValues?: Record<string, string>
  ValidBits?: Record<number, string>
}

interface ServiceDefinition {
  Characteristics: {
    // A service with no optional characteristic carries no Optional list, which the generator reads as empty.
    Optional?: string[]
    Required: string[]
  }
  DefaultDescription: string
  LocalizationKey: string
  ShortUUID: string
}

interface PropertyDefinition {
  DefaultDescription: string
  LocalizationKey: string
  Position: number
}

interface UnitDefinition {
  DefaultDescription: string
  LocalizationKey: string
}

interface CategoryDefinition {
  DefaultDescription: string
  Identifier: number
  UUID: string
}

/** The parts of the HomeKit metadata plist this script reads. */
interface PlistMetadata {
  SchemaVersion: number
  Version: number
  PlistDictionary: {
    SchemaVersion: number
    HAP: {
      Characteristics: Record<string, CharacteristicDefinition>
      Services: Record<string, ServiceDefinition>
      Units: Record<string, UnitDefinition>
      Properties: Record<string, PropertyDefinition>
    }
    HomeKit: {
      Categories: Record<string, CategoryDefinition>
    }
  }
}

/** The parts of the metadata plist of the HomeKit Accessory Simulator this script reads. */
interface SimulatorMetadata {
  Characteristics: SimulatorCharacteristicDefinition[]
}

export interface GeneratedCharacteristic {
  id: string
  UUID: string
  name: string
  className: string
  deprecatedClassName?: string
  since?: string
  deprecatedNotice?: string

  format: string
  units?: string
  properties: number
  maxValue?: number
  minValue?: number
  stepValue?: number
  maxLength?: number

  validValues?: Record<string, string | null> // <value, key>, where a key of null leaves the value without a constant
  validBitMasks?: Record<string, string>

  adminOnlyAccess?: Access[]
  transient?: boolean
  sensitive?: boolean

  classAdditions?: string[]
}

export interface GeneratedService {
  id: string
  UUID: string
  name: string
  className: string
  deprecatedClassName?: string
  since?: string
  deprecatedNotice?: string

  requiredCharacteristics: string[]
  optionalCharacteristics?: string[]
}

// A definition namespace as the guards read it: the manual additions merged into it and the overlaps with the plist those additions declare.
interface Namespace {
  kind: 'characteristic' | 'service'
  manualAdditions: ReadonlyMap<string, GeneratedCharacteristic | GeneratedService>
  overlaps: ReadonlyMap<string, string>
  overlapsName: string
}

// A namespace's plist record as read before its manual additions merge into it.
interface PlistIndex {
  ids: ReadonlySet<string>
  idsByUUID: ReadonlyMap<string, string>
}

const CHARACTERISTICS: Namespace = {
  kind: 'characteristic',
  manualAdditions: CharacteristicManualAdditions,
  overlaps: CharacteristicManualOverlaps,
  overlapsName: 'CharacteristicManualOverlaps',
}

const SERVICES: Namespace = {
  kind: 'service',
  manualAdditions: ServiceManualAdditions,
  overlaps: ServiceManualOverlaps,
  overlapsName: 'ServiceManualOverlaps',
}

const plistData: PlistMetadata = {
  SchemaVersion: plistNumber(metadataFile, 'SchemaVersion'),
  Version: plistNumber(metadataFile, 'Version'),
  PlistDictionary: plistValue(metadataFile, 'PlistDictionary') as PlistMetadata['PlistDictionary'],
}
const simulatorPlistData: SimulatorMetadata = {
  Characteristics: plistValue(defaultPlist, 'Characteristics') as SimulatorCharacteristicDefinition[],
}
const simulatorMfiPlistData: SimulatorMetadata | undefined = fs.existsSync(defaultMfiPlist)
  ? {
      Characteristics: plistValue(defaultMfiPlist, 'Characteristics') as SimulatorCharacteristicDefinition[],
    }
  : undefined

if (plistData.SchemaVersion !== 1) {
  console.warn(`Detected unsupported schema version ${plistData.SchemaVersion}!`)
}
if (plistData.PlistDictionary.SchemaVersion !== 1) {
  console.warn(`Detected unsupported PlistDictionary schema version ${plistData.PlistDictionary.SchemaVersion}!`)
}

console.log(`Parsing version ${plistData.Version}...`)

const shouldParseCharacteristics = checkWrittenVersion('./CharacteristicDefinitions.ts', plistData.Version)
const shouldParseServices = checkWrittenVersion('./ServiceDefinitions.ts', plistData.Version)

if (!options.force && (!shouldParseCharacteristics || !shouldParseServices)) {
  console.log(`Parsed schema version ${plistData.Version} is older than what's already generated. `
    + 'Use --force option to generate and overwrite nonetheless!')
  process.exit(1)
}

const undefinedUnits: string[] = ['micrograms/m^3', 'ppm']

let characteristics: Record<string, CharacteristicDefinition>
const simulatorCharacteristics: Map<string, SimulatorCharacteristicDefinition> = new Map()
let services: Record<string, ServiceDefinition>
let units: Record<string, UnitDefinition>
let categories: Record<string, CategoryDefinition>
const properties: Map<number, string> = new Map()
let adminOnlyMask: number
try {
  characteristics = checkDefined(plistData.PlistDictionary.HAP.Characteristics)
  services = checkDefined(plistData.PlistDictionary.HAP.Services)

  // eslint-disable-next-line unused-imports/no-unused-vars
  units = checkDefined(plistData.PlistDictionary.HAP.Units)
  categories = checkDefined(plistData.PlistDictionary.HomeKit.Categories)

  const props: Record<string, PropertyDefinition> = checkDefined(plistData.PlistDictionary.HAP.Properties)
  adminOnlyMask = 1 << checkDefined(props.adminOnly).Position
  // noinspection JSUnusedLocalSymbols
  for (const [id, definition] of Object.entries(props).sort(([, aDef], [, bDef]) => aDef.Position - bDef.Position)) {
    const perm = characteristicPerm(id)
    if (perm) {
      const num = 1 << definition.Position
      properties.set(num, perm)
    }
  }

  for (const characteristic of simulatorPlistData.Characteristics) {
    simulatorCharacteristics.set(characteristic.UUID, characteristic)
  }
  if (simulatorMfiPlistData) {
    for (const characteristic of simulatorMfiPlistData.Characteristics) {
      simulatorCharacteristics.set(characteristic.UUID, characteristic)
    }
  }
} catch (error) {
  console.log('Unexpected structure of the plist file!')
  throw error
}

// first step is to check if we are up to date on categories
for (const definition of Object.values(categories)) {
  if (definition.Identifier > 36) {
    console.log(`Detected a new category '${definition.DefaultDescription}' with id ${definition.Identifier}`)
  }
}

/**
 * Characteristics
 */

const generatedCharacteristics: Record<string, GeneratedCharacteristic> = {} // indexed by id

for (const [id, definition] of Object.entries(characteristics)) {
  try {
    if (CharacteristicHidden.has(id)) {
      continue
    }

    // "Carbon dioxide Detected" -> "Carbon Dioxide Detected"
    const name = (CharacteristicNameOverrides.get(id)
      ?? definition.DefaultDescription).split(' ').map(entry => entry[0].toUpperCase() + entry.slice(1)).join(' ')
    const deprecatedName = CharacteristicDeprecatedNames.get(id)

    // "Target Door State" -> "TargetDoorState", "PM2.5" -> "PM2_5"
    const className = name.replace(/[\s-]/g, '').replace(/\./g, '_')
    const deprecatedClassName = deprecatedName?.replace(/[\s-]/g, '').replace(/\./g, '_')
    const longUUID = toLongForm(definition.ShortUUID)

    const simulatorCharacteristic = simulatorCharacteristics.get(longUUID)

    const validValues = simulatorCharacteristic?.Constraints?.ValidValues || {}
    const validValuesOverride = CharacteristicValidValuesOverride.get(id)
    if (validValuesOverride) {
      for (const [key, value] of Object.entries(validValuesOverride)) {
        validValues[key] = value
      }
    }
    for (const [value, name] of Object.entries(validValues)) {
      let constName = name.toUpperCase().replace(/\W+/g, '_')
      if (/^[1-9]/.test(constName)) {
        constName = `_${constName}` // variables can't start with a number
      }
      validValues[value] = constName
    }
    const validBits = simulatorCharacteristic?.Constraints?.ValidBits
    let validBitMasks: Record<string, string> | undefined
    if (validBits) {
      validBitMasks = {}
      for (const [value, name] of Object.entries(validBits)) {
        let constName = name.toUpperCase().replace(/\W+/g, '_')
        if (/^[1-9]/.test(constName)) {
          constName = `_${constName}` // variables can't start with a number
        }
        validBitMasks[`${1 << parseInt(value, 10)}`] = `${constName}_BIT_MASK`
      }
    }

    const generatedCharacteristic: GeneratedCharacteristic = {
      id,
      UUID: longUUID,
      name,
      className,
      deprecatedClassName,
      since: CharacteristicSinceInformation.get(id),

      format: definition.Format,
      units: definition.Units,
      properties: definition.Properties,
      minValue: definition.MinValue,
      maxValue: definition.MaxValue,
      stepValue: definition.StepValue,

      // A characteristic takes maxLen for the string format alone, and Apple states a MaxLength on formats beside it, Sensor UUID's data among them.
      maxLength: definition.Format === Formats.STRING
        ? definition.MaxLength
        : undefined,

      validValues,
      validBitMasks,
      classAdditions: CharacteristicClassAdditions.get(id),

      // Apple's admin-only mark asks for an admin's write, and an override states its own access where a read or a notify needs an admin too.
      adminOnlyAccess: (definition.Properties & adminOnlyMask) === 0
        ? undefined
        : [Access.WRITE],
    }

    // call any handler which wants to manually override properties of the generated characteristic
    CharacteristicOverriding.get(id)?.(generatedCharacteristic)

    generatedCharacteristics[id] = generatedCharacteristic
  } catch (error) {
    throw new Error(`Error thrown generating characteristic '${id}' (${definition.DefaultDescription}): ${errorMessage(error)}`, { cause: error })
  }
}

const plistCharacteristics = plistIndex(generatedCharacteristics)
for (const [id, generated] of CharacteristicManualAdditions) {
  checkManualAddition(CHARACTERISTICS, plistCharacteristics, id, generated.UUID)
  generatedCharacteristics[id] = generated
}

/**
 * Services
 */

const generatedServices: Record<string, GeneratedService> = {} // indexed by id

for (const [id, definition] of Object.entries(services)) {
  try {
    // "Carbon dioxide Sensor" -> "Carbon Dioxide Sensor"
    const name = (ServiceNameOverrides.get(id) ?? definition.DefaultDescription).split(' ').map(entry => entry[0].toUpperCase() + entry.slice(1)).join(' ')
    const deprecatedName = ServiceDeprecatedNames.get(id)

    const className = name.replace(/[\s-]/g, '').replace(/\./g, '_')
    const deprecatedClassName = deprecatedName?.replace(/[\s-]/g, '').replace(/\./g, '_')

    const longUUID = toLongForm(definition.ShortUUID)

    const requiredCharacteristics = definition.Characteristics.Required
    const optionalCharacteristics = definition.Characteristics.Optional ?? []

    const configurationOverride = ServiceCharacteristicConfigurationOverrides.get(id)
    if (configurationOverride) {
      if (configurationOverride.removedRequired) {
        for (const entry of configurationOverride.removedRequired) {
          const index = requiredCharacteristics.indexOf(entry)
          if (index !== -1) {
            requiredCharacteristics.splice(index, 1)
          }
        }
      }
      if (configurationOverride.removedOptional) {
        for (const entry of configurationOverride.removedOptional) {
          const index = optionalCharacteristics.indexOf(entry)
          if (index !== -1) {
            optionalCharacteristics.splice(index, 1)
          }
        }
      }

      if (configurationOverride.addedRequired) {
        for (const entry of configurationOverride.addedRequired) {
          if (!requiredCharacteristics.includes(entry)) {
            requiredCharacteristics.push(entry)
          }
        }
      }
      if (configurationOverride.addedOptional) {
        for (const entry of configurationOverride.addedOptional) {
          if (!optionalCharacteristics.includes(entry)) {
            optionalCharacteristics.push(entry)
          }
        }
      }
    }

    const generatedService: GeneratedService = {
      id,
      UUID: longUUID,
      name,
      className,
      deprecatedClassName,
      since: ServiceSinceInformation.get(id),

      requiredCharacteristics,
      optionalCharacteristics,
    }
    generatedServices[id] = generatedService
  } catch (error) {
    throw new Error(`Error thrown generating service '${id}' (${definition.DefaultDescription}): ${errorMessage(error)}`, { cause: error })
  }
}

const plistServices = plistIndex(generatedServices)
for (const [id, generated] of ServiceManualAdditions) {
  checkManualAddition(SERVICES, plistServices, id, generated.UUID)
  generatedServices[id] = generated
}

/**
 * Validation
 */

// Every guard runs before the first output file opens: a regeneration that fails one leaves the committed files untouched.
checkOverrideIds(CHARACTERISTICS, characteristics, [
  ['CharacteristicNameOverrides', CharacteristicNameOverrides],
  ['CharacteristicValidValuesOverride', CharacteristicValidValuesOverride],
  ['CharacteristicOverriding', CharacteristicOverriding],
])
checkOverrideIds(SERVICES, services, [
  ['ServiceNameOverrides', ServiceNameOverrides],
  ['ServiceCharacteristicConfigurationOverrides', ServiceCharacteristicConfigurationOverrides],
])
checkOverlaps(CHARACTERISTICS, plistCharacteristics)
checkOverlaps(SERVICES, plistServices)
checkClassNames()
checkUUIDs(CHARACTERISTICS, generatedCharacteristics)
checkUUIDs(SERVICES, generatedServices)
checkServiceCharacteristics()

/**
 * Output
 */

let characteristicOutput = ''

characteristicOutput += '// THIS FILE IS AUTO-GENERATED - DO NOT MODIFY\n'
characteristicOutput += `// V=${plistData.Version}\n`
characteristicOutput += '\n'

characteristicOutput += 'import { Access, Characteristic, Formats, Perms, Units } from \'../Characteristic.js\'\n'

for (const generated of Object.values(generatedCharacteristics)
  .sort((a, b) => a.className.localeCompare(b.className))) {
  try {
    characteristicOutput += '\n/**\n'
    characteristicOutput += ` * Characteristic "${generated.name}"\n`
    if (generated.since) {
      characteristicOutput += ` * @since iOS ${generated.since}\n`
    }
    if (generated.deprecatedNotice) {
      characteristicOutput += ` * @deprecated ${generated.deprecatedNotice}\n`
    }
    characteristicOutput += ' */\n'

    characteristicOutput += `export class ${generated.className} extends Characteristic {\n`

    characteristicOutput += `  public static readonly UUID: string = ${quote(generated.UUID)}\n\n`

    const classAdditions = generated.classAdditions
    if (classAdditions) {
      characteristicOutput += `${classAdditions.map(line => `  ${line}\n`).join('')}\n`
    }

    const validValuesEntries = Object.entries(generated.validValues ?? {})
    if (validValuesEntries.length) {
      for (const [value, name] of validValuesEntries) {
        if (!name) {
          continue
        }
        const cleanName = name.replace(/_+$/, '') // remove any underscores at the end of the name
        characteristicOutput += `  public static readonly ${cleanName} = ${value}\n`
      }
      characteristicOutput += '\n'
    }
    if (generated.validBitMasks) {
      for (const [value, name] of Object.entries(generated.validBitMasks)) {
        characteristicOutput += `  public static readonly ${name} = ${value}\n`
      }
      characteristicOutput += '\n'
    }

    characteristicOutput += '  constructor() {\n'
    characteristicOutput += `    super(${quote(generated.name)}, ${generated.className}.UUID, {\n`
    characteristicOutput += `      format: Formats.${characteristicFormat(generated.format)},\n`
    characteristicOutput += `      perms: ${arrayLiteral(generatePerms(generated.properties), '      ')},\n`
    if (generated.units && !undefinedUnits.includes(generated.units)) {
      characteristicOutput += `      unit: Units.${characteristicUnit(generated.units)},\n`
    }
    if (generated.minValue != null) {
      characteristicOutput += `      minValue: ${generated.minValue},\n`
    }
    if (generated.maxValue != null) {
      characteristicOutput += `      maxValue: ${generated.maxValue},\n`
    }
    if (generated.stepValue != null) {
      characteristicOutput += `      minStep: ${generated.stepValue},\n`
    }
    if (generated.maxLength != null) {
      characteristicOutput += `      maxLen: ${generated.maxLength},\n`
    }
    if (validValuesEntries.length) {
      characteristicOutput += `      validValues: ${arrayLiteral(Object.keys(generated.validValues!), '      ')},\n`
    }
    if (generated.adminOnlyAccess) {
      const access = generated.adminOnlyAccess.map(value => `Access.${characteristicAccess(value)}`)
      characteristicOutput += `      adminOnlyAccess: ${arrayLiteral(access, '      ')},\n`
    }
    if (generated.transient) {
      characteristicOutput += '      transient: true,\n'
    }
    if (generated.sensitive) {
      characteristicOutput += '      sensitive: true,\n'
    }
    characteristicOutput += '    })\n'
    characteristicOutput += '    this.value = this.getDefaultValue()\n'
    characteristicOutput += '  }\n'
    characteristicOutput += '}\n'
    if (generated.deprecatedClassName) {
      characteristicOutput += '// noinspection JSDeprecatedSymbols\n'
      characteristicOutput += `Characteristic.${generated.deprecatedClassName} = ${generated.className}\n`
    }
    if (generated.deprecatedNotice) {
      characteristicOutput += '// noinspection JSDeprecatedSymbols\n'
    }
    characteristicOutput += `Characteristic.${generated.className} = ${generated.className}\n`
  } catch (error) {
    throw new Error(`Error thrown writing characteristic '${generated.id}' (${generated.className}): ${errorMessage(error)}`, { cause: error })
  }
}

let serviceOutput = ''

serviceOutput += '// THIS FILE IS AUTO-GENERATED - DO NOT MODIFY\n'
serviceOutput += `// V=${plistData.Version}\n`
serviceOutput += '\n'

serviceOutput += 'import { Characteristic } from \'../Characteristic.js\'\n'
serviceOutput += 'import { Service } from \'../Service.js\'\n'

for (const generated of Object.values(generatedServices)
  .sort((a, b) => a.className.localeCompare(b.className))) {
  try {
    serviceOutput += '\n/**\n'
    serviceOutput += ` * Service "${generated.name}"\n`
    if (generated.since) {
      serviceOutput += ` * @since iOS ${generated.since}\n`
    }
    if (generated.deprecatedNotice) {
      serviceOutput += ` * @deprecated ${generated.deprecatedNotice}\n`
    }
    serviceOutput += ' */\n'

    serviceOutput += `export class ${generated.className} extends Service {\n`

    serviceOutput += `  public static readonly UUID: string = ${quote(generated.UUID)}\n\n`

    serviceOutput += '  constructor(displayName?: string, subtype?: string) {\n'
    serviceOutput += `    super(displayName, ${generated.className}.UUID, subtype)\n\n`

    serviceOutput += '    // Required Characteristics\n'
    for (const required of generated.requiredCharacteristics) {
      if (required === 'name') {
        serviceOutput += '    if (!this.testCharacteristic(Characteristic.Name)) { // workaround for Name characteristic collision in constructor\n'
        serviceOutput += `      this.addCharacteristic(Characteristic.Name).updateValue(${quote('Unnamed Service')})\n`
        serviceOutput += '    }\n'
      } else {
        serviceOutput += `    this.addCharacteristic(Characteristic.${generatedCharacteristics[required].className})\n`
      }
    }

    if (generated.optionalCharacteristics?.length) {
      serviceOutput += '\n    // Optional Characteristics\n'
      for (const optional of generated.optionalCharacteristics) {
        serviceOutput += `    this.addOptionalCharacteristic(Characteristic.${generatedCharacteristics[optional].className})\n`
      }
    }

    serviceOutput += '  }\n}\n'
    if (generated.deprecatedClassName) {
      serviceOutput += '// noinspection JSDeprecatedSymbols\n'
      serviceOutput += `Service.${generated.deprecatedClassName} = ${generated.className}\n`
    }
    if (generated.deprecatedNotice) {
      serviceOutput += '// noinspection JSDeprecatedSymbols\n'
    }
    serviceOutput += `Service.${generated.className} = ${generated.className}\n`
  } catch (error) {
    throw new Error(`Error thrown writing service '${generated.id}' (${generated.className}): ${errorMessage(error)}`, { cause: error })
  }
}

// Every generated file renders before the first is written: a throw while rendering any file leaves each one as it was.
const outputs = new Map<string, string>()
  .set(path.join(import.meta.dirname, 'CharacteristicDefinitions.ts'), characteristicOutput)
  .set(classFile('Characteristic'), rewriteProperties('Characteristic', staticProperties(generatedCharacteristics)))
  .set(path.resolve(import.meta.dirname, './CharacteristicDefinitions.spec.ts'), renderCharacteristicTestFile())
  .set(path.join(import.meta.dirname, 'ServiceDefinitions.ts'), serviceOutput)
  .set(classFile('Service'), rewriteProperties('Service', staticProperties(generatedServices)))
  .set(path.resolve(import.meta.dirname, './ServiceDefinitions.spec.ts'), renderServicesTestFile())
for (const [filePath, content] of outputs) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8' })
}

// ------------------------ utils ------------------------
function checkDefined<T>(input: T): T {
  if (!input) {
    throw new Error('value is undefined!')
  }

  return input
}

function characteristicFormat(format: string): string {
  for (const [key, value] of Object.entries(Formats)) {
    if (value === format) {
      return key
    }
  }

  throw new Error(`Unknown characteristic format '${format}'`)
}

function characteristicUnit(unit: string): string {
  for (const [key, value] of Object.entries(Units)) {
    if (value === unit) {
      return key
    }
  }

  throw new Error(`Unknown characteristic unit '${unit}'`)
}

function characteristicAccess(access: number): string {
  for (const [key, value] of Object.entries(Access)) {
    if (value === access) {
      return key
    }
  }

  throw new Error(`Unknown access for '${access}'`)
}

function characteristicPerm(id: string): string | undefined {
  switch (id) {
    case 'aa':
      return 'ADDITIONAL_AUTHORIZATION'
    case 'hidden':
      return 'HIDDEN'
    case 'notify':
      return 'NOTIFY'
    case 'read':
      return 'PAIRED_READ'
    case 'timedWrite':
      return 'TIMED_WRITE'
    case 'write':
      return 'PAIRED_WRITE'
    case 'writeResponse':
      return 'WRITE_RESPONSE'
    case 'broadcast': // used for bluetooth
      return undefined
    // The admin-only mark is no permission HomeKit is served: a type whose properties carry it takes adminOnlyAccess instead.
    case 'adminOnly':
      return undefined
    default:
      throw new Error(`Received unknown perms id: ${id}`)
  }
}

function generatePerms(propertiesBitMap: number): string[] {
  const perms: string [] = []

  for (const [bitMap, name] of properties) {
    if (name === 'ADDITIONAL_AUTHORIZATION') {
      // aa set by homed just signals that aa may be supported. Setting up aa will always require a custom made app though
      continue
    }
    if ((propertiesBitMap | bitMap) === propertiesBitMap) { // if it stays the same the bit is set
      perms.push(`Perms.${name}`)
    }
  }

  assert(perms.length > 0, `perms cannot be empty (${propertiesBitMap})`)
  return perms
}

// The generated files are committed as the linter formats them, which is why the generator writes that text itself: a lint run with no fix checks it after every run.
function quote(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll('\'', '\\\'')}'`
}

// An array of four or more items whose inline form runs past 40 characters breaks one item per line, the defaults of antfu/reasonable-newline.
function arrayLiteral(items: string[], indent: string): string {
  const inline = `[${items.join(', ')}]`
  if (items.length < 4 || inline.length <= 40) {
    return inline
  }

  return `[\n${items.map(item => `${indent}  ${item},\n`).join('')}${indent}]`
}

function checkWrittenVersion(filePath: string, parsingVersion: number): boolean {
  filePath = path.resolve(import.meta.dirname, filePath)

  const content = fs.readFileSync(filePath, { encoding: 'utf8' }).split('\n', 3)
  const v = content[1]
  if (!v.startsWith('// V=')) {
    throw new Error(`Could not detect definition version for '${filePath}'`)
  }

  const version = parseInt(v.replace('// V=', ''), 10)
  return parsingVersion >= version
}

// macOS's plutil reads every plist format and writes what it reads as JSON. The system metadata file also holds data values JSON cannot carry, so the
// generator extracts each value it reads by its key...a dictionary or an array as JSON, a number as its plain text.
function plutilExtract(file: string, key: string, format: 'json' | 'raw'): string {
  return execFileSync('plutil', [
    '-extract',
    key,
    format,
    '-o',
    '-',
    file,
  ], { encoding: 'utf8' })
}

function plistValue(file: string, key: string): unknown {
  return JSON.parse(plutilExtract(file, key, 'json'))
}

function plistNumber(file: string, key: string): number {
  return Number(plutilExtract(file, key, 'raw'))
}

function plistIndex(records: Record<string, GeneratedCharacteristic | GeneratedService>): PlistIndex {
  return {
    ids: new Set(Object.keys(records)),
    idsByUUID: new Map(Object.entries(records).map(([id, record]) => [record.UUID, id])),
  }
}

function label(namespace: Namespace, id: string): string {
  const origin = namespace.manualAdditions.has(id)
    ? 'manual'
    : 'plist'
  return `${origin} ${namespace.kind} '${id}'`
}

// A manual addition replaces a plist definition of its id, or shares a UUID with one, only where its namespace's overlap map declares it.
function checkManualAddition(namespace: Namespace, plist: PlistIndex, id: string, uuid: string): void {
  if (plist.ids.has(id) && namespace.overlaps.get(id) !== id) {
    throw new Error(`The ${label(namespace, id)} shadows the plist ${namespace.kind} of the same id, `
      + `and ${namespace.overlapsName} does not declare the overlap.`)
  }

  const plistId = plist.idsByUUID.get(uuid)
  if (plistId !== undefined && plistId !== id && namespace.overlaps.get(id) !== plistId) {
    throw new Error(`The ${label(namespace, id)} uses UUID ${uuid} of the plist ${namespace.kind} '${plistId}', `
      + `and ${namespace.overlapsName} does not declare the overlap.`)
  }
}

// An override names a type the metadata or a manual addition defines. One that names any other id is refused, because the type it overrides is missing from
// the metadata the generator reads, an older version among them, and the regeneration would drop the type and its difference without a word.
function checkOverrideIds(namespace: Namespace, plist: Record<string, unknown>, overrides: [name: string, map: ReadonlyMap<string, unknown>][]): void {
  for (const [name, map] of overrides) {
    for (const id of map.keys()) {
      if (!Object.hasOwn(plist, id) && !namespace.manualAdditions.has(id)) {
        throw new Error(`The ${name} entry for '${id}' overrides a ${namespace.kind} that neither the plist nor a manual addition defines.`)
      }
    }
  }
}

// Each overlap entry must describe an overlap that occurs, because an entry left standing would silently waive the overlap checks for a later one nobody reviewed.
function checkOverlaps(namespace: Namespace, plist: PlistIndex): void {
  for (const [id, plistId] of namespace.overlaps) {
    const addition = namespace.manualAdditions.get(id)
    const occurs = addition !== undefined && ((id === plistId && plist.ids.has(id)) || plist.idsByUUID.get(addition.UUID) === plistId)
    if (!occurs) {
      throw new Error(`The ${namespace.overlapsName} entry for '${id}' declares an overlap with the plist ${namespace.kind} '${plistId}' that does not occur.`)
    }
  }
}

// The definitions barrel exports every generated class side by side. A class name is unique across the characteristic and service namespaces together.
function checkClassNames(): void {
  const owners = new Map<string, string>()
  const claim = (namespace: Namespace, record: GeneratedCharacteristic | GeneratedService): void => {
    for (const name of [record.className, record.deprecatedClassName]) {
      if (name === undefined) {
        continue
      }

      const owner = `the ${label(namespace, record.id)}`
      const previous = owners.get(name)
      if (previous !== undefined) {
        throw new Error(`The class name ${name} is used by both ${previous} and ${owner}.`)
      }
      owners.set(name, owner)
    }
  }

  for (const record of Object.values(generatedCharacteristics)) {
    claim(CHARACTERISTICS, record)
  }
  for (const record of Object.values(generatedServices)) {
    claim(SERVICES, record)
  }
}

function checkUUIDs(namespace: Namespace, records: Record<string, GeneratedCharacteristic | GeneratedService>): void {
  const owners = new Map<string, string>()
  for (const record of Object.values(records)) {
    const previous = owners.get(record.UUID)
    if (previous !== undefined && namespace.overlaps.get(previous) !== record.id && namespace.overlaps.get(record.id) !== previous) {
      throw new Error(`The ${namespace.kind} UUID ${record.UUID} is used by both the ${label(namespace, previous)} and the ${label(namespace, record.id)}, `
        + `and ${namespace.overlapsName} does not declare the overlap.`)
    }
    owners.set(record.UUID, record.id)
  }
}

// A plist service listing a characteristic the plist lacks is answered by a removedRequired or removedOptional override in the configuration.
function checkServiceCharacteristics(): void {
  for (const service of Object.values(generatedServices)) {
    for (const id of service.requiredCharacteristics.concat(service.optionalCharacteristics ?? [])) {
      if (!Object.hasOwn(generatedCharacteristics, id)) {
        if (CharacteristicHidden.has(id)) {
          throw new Error(`The ${label(SERVICES, service.id)} lists the characteristic '${id}', which CharacteristicHidden hides.`)
        }
        throw new Error(`The ${label(SERVICES, service.id)} lists the characteristic '${id}', which neither the plist nor a manual addition defines.`)
      }
    }
  }
}

// A class file declares one static property per class name the merged definitions assign, and a plist record that a manual addition replaces leaves no property behind.
function staticProperties(records: Record<string, GeneratedCharacteristic | GeneratedService>): [key: string, value: GeneratedCharacteristic | GeneratedService][] {
  const properties: [key: string, value: GeneratedCharacteristic | GeneratedService][] = []
  for (const record of Object.values(records)) {
    for (const name of [record.className, record.deprecatedClassName]) {
      if (name !== undefined) {
        properties.push([name, record])
      }
    }
  }
  return properties.sort(([a], [b]) => a.localeCompare(b))
}

function classFile(className: string): string {
  return path.resolve(import.meta.dirname, `../${className}.ts`)
}

function rewriteProperties(className: string, properties: [key: string, value: GeneratedCharacteristic | GeneratedService][]): string {
  const filePath = classFile(className)
  if (!fs.existsSync(filePath)) {
    throw new Error(`File '${filePath}' does not exist!`)
  }

  const file = fs.readFileSync(filePath, { encoding: 'utf8' })
  const lines = file.split('\n')

  // The spans are read whole before any line moves: a file whose spans cannot be read throws here, before the first file is written, and every
  // generated file is left as it was.
  const spans = generatorSpans(lines)

  // The import block takes the natural order perfectionist/sort-named-imports checks, where PM2_5Density precedes PM10Density, while the static
  // properties below keep the plain localeCompare order the corpus was written in.
  const importSize = spans.imports.end - spans.imports.start - 1
  const naturalOrder = new Intl.Collator('en', { numeric: true }).compare
  const newImports = properties
    .filter(([key, value]) => key === value.className)
    .map(([key]) => key)
    .sort(naturalOrder)
    .map(key => `  ${key},`)
  lines.splice(spans.imports.start + 1, importSize, ...newImports) // remove current imports

  const importDelta = newImports.length - importSize
  const startIndex = spans.properties.start + importDelta
  const stopIndex = spans.properties.end + importDelta

  const amount = stopIndex - startIndex - 1
  const newContentLines = properties.map(([key, value]) => {
    let line = ''

    let deprecatedNotice = value.deprecatedNotice

    if (key !== value.className) {
      deprecatedNotice = `Please use {@link ${className}.${value.className}}.${// prepend deprecated notice
        deprecatedNotice
          ? ` ${deprecatedNotice}`
          : ''}`
    }

    line += '  /**\n'
    line += `   * @group ${className} Definitions\n`
    if (deprecatedNotice) {
      line += `   * @deprecated ${deprecatedNotice}\n`
    }
    line += '   */\n'

    line += `  public static ${key}: typeof ${value.className}`
    return line
  })
  lines.splice(startIndex + 1, amount, ...newContentLines) // insert new lines

  return lines.join('\n')
}

function renderCharacteristicTestFile(): string {
  const characteristics = Object.values(generatedCharacteristics).sort((a, b) => a.className.localeCompare(b.className))

  let testOutput = ''
  testOutput += '// THIS FILE IS AUTO-GENERATED - DO NOT MODIFY\n'
  testOutput += 'import { describe, expect, it } from \'vitest\'\n\n'
  testOutput += 'import { Characteristic } from \'../Characteristic.js\'\n\n'
  testOutput += 'import \'./index.js\'\n\n'
  testOutput += 'describe(\'CharacteristicDefinitions\', () => {'

  for (const generated of characteristics) {
    testOutput += '\n'
    testOutput += `  describe(${quote(generated.className)}, () => {\n`

    // first test is just calling the constructor
    testOutput += '    it(\'should be able to construct\', () => {\n'
    testOutput += `      expect(() => new Characteristic.${generated.className}()).not.toThrow()\n`
    if (generated.deprecatedClassName) {
      testOutput += '      // noinspection JSDeprecatedSymbols\n'
      testOutput += `      expect(() => new Characteristic.${generated.deprecatedClassName}()).not.toThrow()\n`
    }
    testOutput += '    })\n'

    testOutput += '  })\n'
  }

  testOutput += '})\n'
  return testOutput
}

function renderServicesTestFile(): string {
  const services = Object.values(generatedServices).sort((a, b) => a.className.localeCompare(b.className))

  let testOutput = ''
  testOutput += '// THIS FILE IS AUTO-GENERATED - DO NOT MODIFY\n'
  testOutput += 'import { describe, expect, it } from \'vitest\'\n\n'
  testOutput += 'import { Characteristic } from \'../Characteristic.js\'\n'
  testOutput += 'import { Service } from \'../Service.js\'\n\n'
  testOutput += 'import \'./index.js\'\n\n'
  testOutput += 'describe(\'ServiceDefinitions\', () => {'

  for (const generated of services) {
    testOutput += '\n'
    testOutput += `  describe(${quote(generated.className)}, () => {\n`

    // first test is just calling the constructor
    testOutput += '    it(\'should be able to construct\', () => {\n'

    testOutput += `      const service0 = new Service.${generated.className}()\n`
    testOutput += `      const service1 = new Service.${generated.className}('test name')\n`
    testOutput += `      const service2 = new Service.${generated.className}('test name', 'test sub type')\n\n`

    testOutput += '      expect(service0.displayName).toBe(\'\')\n'
    testOutput += `      expect(service0.testCharacteristic(Characteristic.Name)).toBe(${generated.requiredCharacteristics.includes('name')})\n`
    testOutput += '      expect(service0.subtype).toBeUndefined()\n\n'

    testOutput += '      expect(service1.displayName).toBe(\'test name\')\n'
    testOutput += '      expect(service1.testCharacteristic(Characteristic.Name)).toBe(true)\n'
    testOutput += '      expect(service1.getCharacteristic(Characteristic.Name).value).toBe(\'test name\')\n'
    testOutput += '      expect(service1.subtype).toBeUndefined()\n\n'

    testOutput += '      expect(service2.displayName).toBe(\'test name\')\n'
    testOutput += '      expect(service2.testCharacteristic(Characteristic.Name)).toBe(true)\n'
    testOutput += '      expect(service2.getCharacteristic(Characteristic.Name).value).toBe(\'test name\')\n'
    testOutput += '      expect(service2.subtype).toBe(\'test sub type\')\n'

    if (generated.deprecatedClassName) {
      testOutput += '\n      // noinspection JSDeprecatedSymbols\n'
      testOutput += `      expect(() => new Service.${generated.deprecatedClassName}()).not.toThrow()\n`
    }

    testOutput += '    })\n'

    testOutput += '  })\n'
  }

  testOutput += '})\n'
  return testOutput
}
