import { campgrounds } from './campgrounds'
import { isValidCampground } from './campgroundSchema'

const PARKS = 'https://www.parks.ca.gov/pages'
const STATE = 'California State Parks'
const NPS = 'National Park Service'
const EID = 'El Dorado Irrigation District'

// Each map was opened and looked at on 2026-12-31. It shows the campground named in the entry, with
// numbered sites, unless marked 'park': a map of the whole park that only marks the campground.
// A campground with no official map is listed here as 'none'.
const MAPS = {
  'emerald-bay-eagle-point': [`${PARKS}/506/files/EBSP_EaglePoint_CampgroundMap201605.pdf`, STATE],
  'van-damme-sp': [`${PARKS}/433/files/VanDamSBPDF.pdf`, STATE],
  'humboldt-redwoods-burlington': [`${PARKS}/425/files/HumboldtRedwoodsSP_CampMap122914.pdf`, STATE],
  'mcarthur-burney-falls': [`${PARKS}/455/files/McArthur-BurneyFallsMemorialSP_CampMap2018.pdf`, STATE],
  'samuel-p-taylor': [`${PARKS}/469/files/SamuelPTaylor_CampgroundMap_093024_FINAL.pdf`, STATE],
  // The file name says Bale Grist Mill; the map is titled Bothe-Napa Valley (Ritchey Creek Campground).
  'bothe-napa-valley': [`${PARKS}/477/files/BaleGristMill_campground_yurts.pdf`, STATE],
  // The park's campground maps (on its page, and SonomaBodegaWillowPomo090616.pdf) show Willow Creek
  // and Pomo Canyon, not Bodega Dunes.
  'sonoma-coast-bodega-dunes': [`${PARKS}/451/files/SonomaCoastSP_Infosheet_8.5x11_062526_FINAL.pdf`, STATE, 'park'],
  'castle-crags': [`${PARKS}/454/files/CastleCragsCampgroundMap2014.pdf`, STATE],
  'clear-lake-sp': [`${PARKS}/473/files/ClearLakeSP_CampMap2019.pdf`, STATE],
  'lake-oroville-loafer-creek': [`${PARKS}/462/files/LakeOrovilleSRACampMap081314.pdf`, STATE],
  'plumas-eureka': [`${PARKS}/507/files/PlumasEurekaSP_Infosheet_8.5x11_022726_FINAL.pdf`, STATE, 'park'],
  'mount-tamalpais-pantoll': [`${PARKS}/471/files/MtTamalpais_Infosheet_11x17_FINAL.pdf`, STATE, 'park'],
  'donner-memorial': [`${PARKS}/503/files/DonnerMemorialSPCampgroundMap2013.pdf`, STATE],
  'sugar-pine-point': [`${PARKS}/510/files/sugar_pine_point_camp_map_110926.pdf`, STATE],
  'portola-redwoods': [`${PARKS}/539/files/PortolaRedwoodsSP_CampMap2019.pdf`, STATE],
  'standish-hickey': [`${PARKS}/423/files/StandishHickeyCampgroundMap2009.pdf`, STATE],
  'redwood-jedediah-smith': [`${PARKS}/413/files/JedediahSmithRedwoodsSP_CampMap2019.pdf`, STATE],
  'redwood-gold-bluffs-beach': [`${PARKS}/415/files/GoldBluffs_CampMap_081926_FINAL.pdf`, STATE],
  'lassen-manzanita-lake': ['https://www.nps.gov/lavo/planyourvisit/images/ManzanitaLakeCG_Map_960W.jpg', NPS],
  'yosemite-upper-pines': ['https://www.nps.gov/yose/planyourvisit/images/pinescombined.jpg', NPS],
  'silver-lake-west': ['https://www.eid.org/home/showpublisheddocument/11071/636661274244400000', EID],
  'ice-house-reservoir': ['https://www.fs.usda.gov/media/121999', 'U.S. Forest Service'],
  // EID's page of Sly Park maps: the numbered sites first, then the group and equestrian camps.
  'sly-park': ['https://www.eid.org/recreation/park-maps', EID],
}

describe('campground maps', () => {
  it('gives every campground the official map that was checked for it', () => {
    const actual = Object.fromEntries(
      campgrounds.map((c) => [
        c.id,
        c.mapUrl ? [c.mapUrl, c.mapSourceName, ...(c.mapKind ? [c.mapKind] : [])] : 'none',
      ]),
    )
    expect(actual).toEqual(MAPS)
  })

  describe('schema', () => {
    const bare = { ...campgrounds[0] }
    for (const field of ['mapUrl', 'mapSourceName', 'mapKind']) delete bare[field]
    const map = { mapUrl: 'https://www.parks.ca.gov/map.pdf', mapSourceName: 'California State Parks' }

    it.each([
      ['no map', {}],
      ['a map with its source', map],
      ['a park map', { ...map, mapKind: 'park' }],
    ])('accepts %s', (_name, fields) => {
      expect(isValidCampground({ ...bare, ...fields })).toBe(true)
    })

    it.each([
      ['a map with no source', { mapUrl: map.mapUrl }],
      ['a blank source', { ...map, mapSourceName: ' ' }],
      ['a source with no map', { mapSourceName: map.mapSourceName }],
      ['a kind with no map', { mapKind: 'park' }],
      ['a link that is not https', { ...map, mapUrl: 'http://www.parks.ca.gov/map.pdf' }],
      ['a link that is not a URL', { ...map, mapUrl: 'map.pdf' }],
      ['an unknown kind', { ...map, mapKind: 'trail' }],
    ])('rejects %s', (_name, fields) => {
      expect(isValidCampground({ ...bare, ...fields })).toBe(false)
    })
  })
})
