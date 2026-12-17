import type { Frame } from './gestures'

export interface BookArtwork {
  image: HTMLCanvasElement
  color: string
}

export interface RoomBook {
  title: string
  cover: number
  artwork?: BookArtwork
}

export interface RoomMode {
  angle: number
  elev: number
  close: boolean
  library?: boolean
  frame?: Frame
  night: boolean
  lamp: boolean
  moving: boolean
  unlocked: boolean[]
  books: RoomBook[]
}

export interface RoomHit {
  key: string
  x: number
  y: number
  width: number
  height: number
}

export interface RoomScene {
  render(mode: RoomMode): readonly RoomHit[]
  dispose(): void
}
