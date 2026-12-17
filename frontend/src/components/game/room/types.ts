export interface RoomMode {
  angle: number
  elev: number
  close: boolean
  night: boolean
  lamp: boolean
  moving: boolean
  unlocked: boolean[]
  books: string[]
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
