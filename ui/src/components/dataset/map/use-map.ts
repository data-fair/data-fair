// maplibre 6 has no default export
import * as maplibregl from 'maplibre-gl'
import type { Map, ControlPosition, LegacyFilterSpecification, LngLatBoundsLike } from 'maplibre-gl'
import { type AddLayerObject, type DataDrivenPropertyValueSpecification, type ExpressionSpecification } from 'maplibre-gl'
import { useMapStyle } from './use-map-style'
import debounce from 'debounce'
import { formatValue } from '../../../composables/dataset/lines'
import { buildPopupHtml } from './popup-content'
import './maplibre-worker'

const fitBoundsOpts = { maxZoom: 15, padding: 40 }

export const useMap = (
  mapEl: Ref<HTMLElement | null>,
  tileUrl: Ref<string | undefined>,
  selectable: boolean,
  selectedItem: Ref<string>,
  noInteraction: boolean,
  cols: string[],
  navigationPosition: ControlPosition,
  bbox: Ref<LngLatBoundsLike | undefined>,
  t: (key: string) => string,
  categoryExpr?: Ref<ExpressionSpecification | undefined>
) => {
  const { sendUiNotif } = useUiNotif()
  const { style, dataLayers } = useMapStyle(categoryExpr)
  const { id, dataset } = useDatasetStore()
  const localeDayjs = useLocaleDayjs()

  let _map: Map
  let styleLoaded = false
  // maplibre 6 dropped WebGL1 and now THROWS GPUInitializationError from the constructor where
  // maplibre 5 emitted an "error" event, so a browser that cannot give us a WebGL2 context has
  // to be caught here instead — and remembered, or every watcher tick would raise the toast again
  let mapUnavailable = false
  const getMap = () => {
    if (!tileUrl.value || !bbox.value || !mapEl.value) return
    if (_map) return _map
    if (mapUnavailable) return
    let map: Map
    try {
      map = _map = new maplibregl.Map({
        container: mapEl.value,
        style,
        transformRequest: (url) => {
          if (url.startsWith($siteUrl)) {
          // include cookies, for data-fair sessions
            return { url, credentials: 'include' }
          } else {
            return { url }
          }
        },
        // preserveDrawingBuffer: noInteraction, // for capture ? TODO: only apply this if in a capture context ?
        attributionControl: false,
        // the map's region label and its controls speak the page's language (RGAA 8.7)
        locale: {
          'Map.Title': t('mapTitle'),
          'NavigationControl.ZoomIn': t('zoomIn'),
          'NavigationControl.ZoomOut': t('zoomOut'),
          'Popup.Close': t('closePopup')
        }
      }).addControl(new maplibregl.AttributionControl({
        compact: false
      }))
    } catch (error) {
      mapUnavailable = true
      sendUiNotif({ type: 'error', error, msg: t('mapError') })
      return
    }

    if (!noInteraction) {
      map.addControl(new maplibregl.NavigationControl({ showCompass: false }), navigationPosition ?? 'top-right')
    }

    // Disable map rotation using right click + drag
    map.dragRotate.disable()
    // Disable map rotation using touch rotation gesture
    map.touchZoomRotate.disableRotation()

    map.on('error', (e) => {
      sendUiNotif({ type: 'error', error: e.error, msg: t('mapError') })
    })

    map.once('load', () => { styleLoaded = true; initCustomSource() })

    fitBBox({ duration: 0 })

    // Create a popup, but don't add it to the map yet.
    const popup = new maplibregl.Popup({ closeButton: true, closeOnClick: true })

    const emptyFilter: LegacyFilterSpecification = ['==', '_id', '']
    const pointFilter: LegacyFilterSpecification = ['==', '$type', 'Point']

    const clearHoverFilter = () => {
      map.setFilter('results_hover', emptyFilter)
      map.setFilter('results_point_hover', ['all', pointFilter, emptyFilter])
    }

    popup.on('close', () => {
      // Guard against the brief window during which the tileUrl watcher has
      // removed every data layer and not yet re-added them.
      if (map.getLayer('results_selected')) {
        map.setFilter('results_selected', emptyFilter)
      }
      if (map.getLayer('results_point_selected')) {
        map.setFilter('results_point_selected', ['all', pointFilter, emptyFilter])
      }
    })

    let hoveredId: string | undefined
    const moveCallback = (e: any) => {
      const feature = map.queryRenderedFeatures(e.point).find(f => f.source === 'data-fair')
      if (!feature) return

      const id = feature.properties._id
      if (id !== undefined && id !== hoveredId) {
        hoveredId = id
        const itemFilter: LegacyFilterSpecification = ['==', '_id', id]
        map.setFilter('results_hover', itemFilter)
        map.setFilter('results_point_hover', ['all', pointFilter, itemFilter])
      }
      // Change the cursor style as a UI indicator.
      map.getCanvas().style.cursor = 'pointer'
    }

    const clickCallback = async (e: any) => {
      if (!dataset.value?.schema) return
      const feature = map.queryRenderedFeatures(e.point).find(f => f.source === 'data-fair')
      if (!feature) return

      if (feature.properties._id === undefined) return

      if (selectable) {
        if (selectedItem.value === feature.properties._id) selectedItem.value = ''
        else selectedItem.value = feature.properties._id
      } else {
        const qs = `_id:"${feature.properties._id}"`
        const select = dataset.value.schema
          .filter(field => !field['x-calculated'] && field['x-refersTo'] !== 'https://purl.org/geojson/vocab#geometry')
          .map(field => field.key)
          .join(',')
        const params: Record<string, string> = { qs, size: '1', select }
        if (dataset.value.draftReason) params.draft = 'true'
        const item = (await $fetch(`datasets/${id}/lines`, { params })).results[0]
        if (!item) return

        // both the column titles and the cell values are user-authored, and setHTML does not
        // sanitize — buildPopupHtml escapes them (see popup-content.ts)
        const html = buildPopupHtml(dataset.value.schema
          .filter(field => !field['x-calculated'] && field['x-refersTo'] !== 'https://purl.org/geojson/vocab#geometry')
          .filter(field => !cols.length || cols.includes(field.key))
          .filter(field => item[field.key] !== undefined)
          .map(field => ({
            label: field.title || field['x-originalName'] || field.key,
            value: formatValue(item[field.key], field, null, localeDayjs)
          })))

        // Populate the popup and set its coordinates
        // based on the feature found.
        popup.setLngLat(e.lngLat)
          .setHTML(html)
          .addTo(map)

        const itemFilter: LegacyFilterSpecification = ['==', '_id', feature.properties._id]
        map.setFilter('results_selected', itemFilter)
        map.setFilter('results_point_selected', ['all', pointFilter, itemFilter])
      }
    }

    const debouncedMoveCallback = debounce(moveCallback, 30)

    const leaveCallback = () => {
      debouncedMoveCallback.clear()
      map.getCanvas().style.cursor = ''
      hoveredId = undefined
      clearHoverFilter()
    }

    const interactiveLayers: Array<{ id: string, move: typeof moveCallback }> = [
      { id: 'results_polygon', move: debouncedMoveCallback },
      { id: 'results_line', move: debouncedMoveCallback },
      { id: 'results_point', move: moveCallback },
    ]
    interactiveLayers.forEach(({ id, move }) => {
      if (!dataLayers.value.some(layer => layer.id === id)) return
      map.on('mousemove', id, move)
      map.on('mouseleave', id, leaveCallback)
      if (!noInteraction) {
        map.on('click', id, clickCallback)
      }
    })

    return map
  }

  watch(bbox, () => {
    fitBBox()
  })
  const fitBBox = (extraOpts = {}) => {
    if (!bbox.value) sendUiNotif({ type: 'error', msg: t('noGeoData') })
    else if (Array.isArray(bbox.value) && !bbox.value.length) sendUiNotif({ type: 'warning', msg: t('noData') })
    else getMap()?.fitBounds(bbox.value, { ...fitBoundsOpts, ...extraOpts })
  }

  watch(tileUrl, () => {
    const map = getMap()
    if (!map) return
    // First clear layers and source to be able to change the tiles url
    dataLayers.value.forEach(layer => {
      if (map.getLayer(layer.id)) map.removeLayer(layer.id)
    })
    if (map.getSource('data-fair')) map.removeSource('data-fair')

    // Then add them again
    initCustomSource()
  })

  // the category expression usually arrives after the layers were added
  // (values fetch resolving later than the tile url change) — apply it live
  // all three are color properties, so a single value type covers them — which matters since
  // maplibre 6 types setPaintProperty generically on the property name
  type CategoryPaintProp = 'fill-color' | 'line-color' | 'circle-color'
  const categoryPaint: Array<[string, CategoryPaintProp]> = [
    ['results_polygon', 'fill-color'],
    ['results_polygon_outline', 'line-color'],
    ['results_line', 'line-color'],
    ['results_point', 'circle-color']
  ]
  if (categoryExpr) {
    watch(categoryExpr, () => {
      const map = getMap()
      if (!map || !styleLoaded) return
      for (const [layerId, prop] of categoryPaint) {
        if (map.getLayer(layerId)) {
          const layer = dataLayers.value.find(l => l.id === layerId) as AddLayerObject & { paint: Record<CategoryPaintProp, DataDrivenPropertyValueSpecification<string>> }
          map.setPaintProperty(layerId, prop, layer.paint[prop])
        }
      }
    })
  }

  watch(selectedItem, () => {
    applySelectedFilter()
  })
  const applySelectedFilter = () => {
    const map = getMap()
    if (!map || !styleLoaded) return
    const itemFilter: LegacyFilterSpecification = ['==', '_id', selectedItem.value]
    map.setFilter('results_selected', itemFilter)
    map.setFilter('results_point_selected', ['all', ['==', '$type', 'Point'], itemFilter])
  }

  const initCustomSource = () => {
    if (!tileUrl.value) return
    const map = getMap()
    if (!map || !styleLoaded) return
    map.addSource('data-fair', { type: 'vector', tiles: [tileUrl.value] })
    dataLayers.value.forEach(layer => {
      map.addLayer(layer, $uiConfig.map.beforeLayer)
    })
    applySelectedFilter()

    if (!selectable && selectedItem.value) {
      dataLayers.value.forEach(layer => {
        if (!layer.id.endsWith('_selected')) {
          map.setFilter(layer.id, ['==', '_id', ''])
        }
      })
    }
  }
}
