import { useEffect, useRef, useState, useCallback } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import './App.css'

const API = import.meta.env.VITE_API 
const WS_URL = import.meta.env.VITE_WS_URL

interface PathInfo {
  name: string
  points: number
  distanceKm: number
  start: [number, number]
  end: [number, number]
}

interface ReceivedPosition {
  latitude: number
  longitude: number
  timestamp: string
  durationMs?: number
}

interface BufferedPosition extends ReceivedPosition {
  durationMs: number
}

const VEHICLE_IMAGES: Record<string, string> = {
  car: '/car.png',
  bike: '/bike.png',
  bus: '/bus.png',
}

const MIN_SEGMENT_DURATION_MS = 150

/** Bearing in degrees from p1→p2 for rotating the vehicle icon */
function computeBearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180
  const toDeg = (r: number) => (r * 180) / Math.PI
  const dLon = toRad(lon2 - lon1)
  const y = Math.sin(dLon) * Math.cos(toRad(lat2))
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLon)
  return (toDeg(Math.atan2(y, x)) + 90) % 360
}

function App() {
  const mapRef = useRef<L.Map | null>(null)
  const mapElRef = useRef<HTMLDivElement | null>(null)
  const markerRef = useRef<L.Marker | null>(null)
  const polylineRef = useRef<L.Polyline | null>(null)
  const trailRef = useRef<L.Polyline | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const animFrameRef = useRef<number>(0)

  const targetPosRef = useRef<{ lat: number; lng: number } | null>(null)
  const trailCoordsRef = useRef<L.LatLngExpression[]>([])
  const currentPosRef = useRef<{ lat: number; lng: number } | null>(null)
  const playbackQueueRef = useRef<BufferedPosition[]>([])
  const activeSegmentRef = useRef<{
    from: { lat: number; lng: number }
    to: BufferedPosition
    startedAt: number
    durationMs: number
  } | null>(null)
  const playbackStartedRef = useRef(false)
  const pendingEndRef = useRef(false)
  const playbackFinishedRef = useRef(false)

  const [paths, setPaths] = useState<PathInfo[]>([])
  const [selectedPath, setSelectedPath] = useState('')
  const [speed, setSpeed] = useState('10')
  const [vehicle, setVehicle] = useState('car')
  const [status, setStatus] = useState<'idle' | 'running' | 'finished'>('idle')
  const [lastPosition, setLastPosition] = useState<ReceivedPosition | null>(null)
  const [posCount, setPosCount] = useState(0)
  const [totalDistanceKm, setTotalDistanceKm] = useState(0)
  const [estimatedTimeSec, setEstimatedTimeSec] = useState(0)

  // Init map
  useEffect(() => {
    if (!mapElRef.current || mapRef.current) return
    const map = L.map(mapElRef.current, {
      center: [20.0, 73.8],
      zoom: 12,
      zoomControl: true,
      scrollWheelZoom: true,
    })
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map)
    mapRef.current = map
    return () => {
      map.remove()
      mapRef.current = null
    }
  }, [])

  // Fetch available routes
  useEffect(() => {
    fetch(`${API}/api/paths`)
      .then((r) => r.json())
      .then((data: PathInfo[]) => {
        setPaths(data)
        if (data.length > 0) setSelectedPath(data[0].name)
      })
      .catch(console.error)
  }, [])

  const finishPlayback = useCallback(() => {
    if (
      playbackFinishedRef.current ||
      !pendingEndRef.current ||
      activeSegmentRef.current ||
      playbackQueueRef.current.length > 0
    ) {
      return
    }

    playbackFinishedRef.current = true

    const target = currentPosRef.current ?? targetPosRef.current
    if (target && mapRef.current) {
      L.circleMarker([target.lat, target.lng], {
        radius: 7,
        color: '#dc2626',
        fillColor: '#ef4444',
        fillOpacity: 1,
        weight: 2,
      })
        .addTo(mapRef.current)
        .bindPopup('End')
    }

    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current)
      animFrameRef.current = 0
    }

    setStatus('finished')
  }, [])

  const startAnimLoop = useCallback(() => {
    if (animFrameRef.current) return

    const tick = (now: number) => {
      const marker = markerRef.current
      const map = mapRef.current

      if (marker) {
        if (!activeSegmentRef.current) {
          const canDrainQueue =
            playbackStartedRef.current || playbackQueueRef.current.length > 0 || pendingEndRef.current

          if (canDrainQueue && playbackQueueRef.current.length > 0 && currentPosRef.current) {
            const nextPoint = playbackQueueRef.current.shift() as BufferedPosition
            const fromPoint = currentPosRef.current

            activeSegmentRef.current = {
              from: fromPoint,
              to: nextPoint,
              startedAt: now,
              durationMs: Math.max(nextPoint.durationMs, MIN_SEGMENT_DURATION_MS),
            }
            playbackStartedRef.current = true

            const el = marker.getElement()
            const img = el?.querySelector('.vehicle-img') as HTMLElement
            if (img) {
              const bearing = computeBearing(
                fromPoint.lat,
                fromPoint.lng,
                nextPoint.latitude,
                nextPoint.longitude,
              )
              img.style.transform = `rotate(${bearing}deg)`
            }
          }
        }

        const segment = activeSegmentRef.current
        if (segment) {
          const elapsed = now - segment.startedAt
          const progress = Math.min(elapsed / segment.durationMs, 1)
          const lat = segment.from.lat + (segment.to.latitude - segment.from.lat) * progress
          const lng = segment.from.lng + (segment.to.longitude - segment.from.lng) * progress

          marker.setLatLng([lat, lng])
          map?.panTo([lat, lng], { animate: false })

          const lastTrailPoint = trailCoordsRef.current[trailCoordsRef.current.length - 1] as
            | [number, number]
            | undefined
          if (
            !lastTrailPoint ||
            Math.abs(lastTrailPoint[0] - lat) > 0.000005 ||
            Math.abs(lastTrailPoint[1] - lng) > 0.000005
          ) {
            trailCoordsRef.current.push([lat, lng])
            trailRef.current?.setLatLngs(trailCoordsRef.current)
          }

          if (progress >= 1) {
            const finalPoint: [number, number] = [segment.to.latitude, segment.to.longitude]
            marker.setLatLng(finalPoint)
            currentPosRef.current = { lat: segment.to.latitude, lng: segment.to.longitude }
            targetPosRef.current = { lat: segment.to.latitude, lng: segment.to.longitude }

            const exactTrailPoint = trailCoordsRef.current[trailCoordsRef.current.length - 1] as
              | [number, number]
              | undefined
            if (
              !exactTrailPoint ||
              exactTrailPoint[0] !== finalPoint[0] ||
              exactTrailPoint[1] !== finalPoint[1]
            ) {
              trailCoordsRef.current.push(finalPoint)
              trailRef.current?.setLatLngs(trailCoordsRef.current)
            }

            setLastPosition({
              latitude: segment.to.latitude,
              longitude: segment.to.longitude,
              timestamp: segment.to.timestamp,
              durationMs: segment.to.durationMs,
            })

            activeSegmentRef.current = null
            finishPlayback()
          }
        }
      }

      if (playbackFinishedRef.current) {
        animFrameRef.current = 0
        return
      }

      animFrameRef.current = requestAnimationFrame(tick)
    }

    animFrameRef.current = requestAnimationFrame(tick)
  }, [finishPlayback])

  const cleanup = useCallback(() => {
    if (wsRef.current) {
      if (wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ action: 'stop' }))
      }
      wsRef.current.close()
      wsRef.current = null
    }
    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current)
      animFrameRef.current = 0
    }
    targetPosRef.current = null
    currentPosRef.current = null
    playbackQueueRef.current = []
    activeSegmentRef.current = null
    playbackStartedRef.current = false
    pendingEndRef.current = false
    playbackFinishedRef.current = false
  }, [])

  const stopTracking = useCallback(() => {
    cleanup()
    setStatus('idle')
  }, [cleanup])

  const startTracking = useCallback(() => {
    cleanup()
    const map = mapRef.current
    if (!map || !selectedPath) return

    // Clear old layers
    if (markerRef.current) {
      map.removeLayer(markerRef.current)
      markerRef.current = null
    }
    if (polylineRef.current) {
      map.removeLayer(polylineRef.current)
      polylineRef.current = null
    }
    if (trailRef.current) {
      map.removeLayer(trailRef.current)
      trailRef.current = null
    }
    trailCoordsRef.current = []
    playbackQueueRef.current = []
    activeSegmentRef.current = null
    playbackStartedRef.current = false
    pendingEndRef.current = false
    playbackFinishedRef.current = false
    setPosCount(0)
    setLastPosition(null)

    const ws = new WebSocket(WS_URL)
    wsRef.current = ws

    ws.onopen = () => {
      ws.send(JSON.stringify({ action: 'start', path: selectedPath, speed }))
    }

    ws.onmessage = (ev) => {
      const data = JSON.parse(ev.data)

      if (data.type === 'init') {
        const startPos: [number, number] = [data.start[0], data.start[1]]

        // Trail line (builds up as vehicle moves — no full route known upfront)
        trailRef.current = L.polyline([], {
          color: '#0f766e',
          weight: 4,
          opacity: 0.85,
        }).addTo(map)

        // Start marker
        L.circleMarker(startPos, {
          radius: 7,
          color: '#16a34a',
          fillColor: '#22c55e',
          fillOpacity: 1,
          weight: 2,
        })
          .addTo(map)
          .bindPopup('Start')

        // Vehicle marker
        const iconUrl = VEHICLE_IMAGES[vehicle] || '/car.png'
        const icon = L.divIcon({
          html: `<img src="${iconUrl}" class="vehicle-img" alt="${vehicle}" />`,
          className: 'vehicle-icon',
          iconSize: [40, 40],
          iconAnchor: [20, 20],
        })
        markerRef.current = L.marker(startPos, { icon }).addTo(map)
        targetPosRef.current = { lat: startPos[0], lng: startPos[1] }
        currentPosRef.current = { lat: startPos[0], lng: startPos[1] }
        trailCoordsRef.current = [startPos]
        trailRef.current.setLatLngs(trailCoordsRef.current)

        map.setView(startPos, 15)

        setTotalDistanceKm(data.totalDistanceKm)
        setEstimatedTimeSec(data.estimatedTimeSec)
        setStatus('running')
        startAnimLoop()
      }

      if (data.type === 'position') {
        playbackQueueRef.current.push({
          latitude: data.latitude,
          longitude: data.longitude,
          timestamp: data.timestamp,
          durationMs: Math.max(data.durationMs ?? 1000, MIN_SEGMENT_DURATION_MS),
        })
        setPosCount((c) => c + 1)
      }

      if (data.type === 'end') {
        pendingEndRef.current = true
        finishPlayback()
      }

      if (data.type === 'error') {
        console.error('Server error:', data.message)
        setStatus('idle')
      }
    }

    ws.onerror = () => {
      ws.close()
      wsRef.current = null
      setStatus('idle')
    }
  }, [selectedPath, speed, vehicle, cleanup, finishPlayback, startAnimLoop])

  // Cleanup on unmount
  useEffect(() => () => cleanup(), [cleanup])

  const running = status === 'running'

  const formatTime = (s: number) => {
    const m = Math.floor(s / 60)
    const sec = Math.floor(s % 60)
    return `${m}m ${sec}s`
  }

  return (
    <main className="page-shell">
      <section className="hero-panel">
        <p className="eyebrow">Vehicle Tracker</p>
        <h1>Live Tracking</h1>

        <div className="controls">
          <label>
            <span className="label-text">Route</span>
            <select
              value={selectedPath}
              onChange={(e) => setSelectedPath(e.target.value)}
              disabled={running}
            >
              {paths.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name} — {p.distanceKm} km
                </option>
              ))}
            </select>
          </label>

          <label>
            <span className="label-text">Vehicle</span>
            <select
              value={vehicle}
              onChange={(e) => setVehicle(e.target.value)}
              disabled={running}
            >
              <option value="car">Car</option>
              <option value="bike">Bike</option>
              <option value="bus">Bus</option>
            </select>
          </label>

          <label>
            <span className="label-text">Simulation Speed</span>
            <select value={speed} onChange={(e) => setSpeed(e.target.value)} disabled={running}>
              <option value="1">1× (Real-time)</option>
              <option value="2">2×</option>
              <option value="5">5×</option>
              <option value="10">10×</option>
              <option value="20">20×</option>
              <option value="50">50×</option>
            </select>
          </label>

          <div className="btn-row">
            {!running ? (
              <button className="btn-primary" onClick={startTracking}>
                {status === 'finished' ? '↻ Restart' : '▶ Start Tracking'}
              </button>
            ) : (
              <button className="btn-danger" onClick={stopTracking}>
                ■ Stop
              </button>
            )}
          </div>
        </div>

        {status !== 'idle' && (
          <div className="telemetry">
            <div className="telem-grid">
              <div className="telem-item">
                <span className="telem-label">Status</span>
                <span className={`telem-value status-${status}`}>
                  {status === 'running' ? '● Live' : '✓ Finished'}
                </span>
              </div>
              <div className="telem-item">
                <span className="telem-label">Updates Received</span>
                <span className="telem-value">{posCount}</span>
              </div>
              <div className="telem-item">
                <span className="telem-label">Total Distance</span>
                <span className="telem-value">{totalDistanceKm} km</span>
              </div>
              <div className="telem-item">
                <span className="telem-label">Est. Journey Time</span>
                <span className="telem-value">{formatTime(estimatedTimeSec)}</span>
              </div>
              {lastPosition && (
                <>
                  <div className="telem-item">
                    <span className="telem-label">Latitude</span>
                    <span className="telem-value">{lastPosition.latitude}</span>
                  </div>
                  <div className="telem-item">
                    <span className="telem-label">Longitude</span>
                    <span className="telem-value">{lastPosition.longitude}</span>
                  </div>
                  <div className="telem-item telem-full">
                    <span className="telem-label">Timestamp</span>
                    <span className="telem-value ts">
                      {new Date(lastPosition.timestamp).toLocaleString()}
                    </span>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </section>

      <section className="map-panel" aria-label="Tracking Map">
        <div ref={mapElRef} className="map-frame" />
      </section>
    </main>
  )
}

export default App
