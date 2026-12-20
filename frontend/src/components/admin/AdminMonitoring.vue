<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onBeforeUnmount, shallowRef, ref, watch } from 'vue'
import { authorized } from '@/api/admin'
import { useLocaleStore } from '@/stores/locale'
import { IonIcon } from '@ionic/vue'
import { refreshOutline, timeOutline, peopleOutline, pulseOutline, personOutline } from 'ionicons/icons'
import { monitorWords } from './monitorCopy'

const MetricChart = defineAsyncComponent(() => import('./MetricChart.vue'))
const locale = useLocaleStore()
const w = computed(() => monitorWords(locale.language))
const periods = ['1h','24h','7d','30d']
const period = (code:string) => code.slice(0,-1) + ' ' + (code.endsWith('d') ? w.value.day : w.value.hour)
const selected = ref(-1)
const layers = ref([true,true])
function toggle(i: number) {
  layers.value[i] = !layers.value[i]
  if (!layers.value.some(Boolean)) layers.value[1-i] = true
}
function fmt(v:number|null|undefined, digits = 0){
  return v == null ? '—' : v.toLocaleString(locale.localeTag,{maximumFractionDigits:digits})
}
const pct = (v:number|null|undefined) => v == null ? '—' : fmt(v) + ' %'
const gb = (v:number|null|undefined) => v == null ? '—' : fmt(v/1e9,1)+' '+w.value.gb
function time(t:number, clock=true){
  return new Date(t*1000).toLocaleString(locale.localeTag,clock ? {hour:'2-digit',minute:'2-digit'} : {month:'short',day:'numeric'})
}
const round = (v:number) => Math.round(v*10)/10
function atEnd(values:Point[]|undefined) {
  const end=values?.at(-1)
  return end && report.value?.sampled === end[0] ? end[1] : null
}
function samples(values:Point[]|undefined) {
  const r=report.value
  if(!r?.sampled)return []
  const start = r.sampled - (r.timestamp - r.start)
  const series=new Map(values)
  return Array.from({length:Math.floor((r.timestamp-r.start)/r.step)+1},(_,i)=>{
    const value=series.get(start+i*r.step)
    return value == null ? null : round(value)
  })
}
const host = computed(()=>report.value?.host)
const api = computed(()=>report.value?.api)
const charts = computed(()=>[
  {name:w.value.cpu, color:'blue', values:samples(host.value?.cpu), now:atEnd(host.value?.cpu)},
  {name:w.value.mem, color:'purple',values:samples(host.value?.memory), now:atEnd(host.value?.memory)},
])
const series = computed(()=>charts.value.filter((_,i)=>layers.value[i]))
const trendLabels = computed(()=>series.value[0]?.values.map((_,i)=>time(report.value!.start+i*report.value!.step,span.value.endsWith('h'))) ?? [])
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
function isSample(value: unknown): value is number | null {
  return value === null || isCount(value)
}
const activity = computed(() => {
  const r = report.value
  // v1 rounded counts and suppressed small groups. It cannot supply exact totals.
  if (r?.activity_mode !== 'aggregate_v2' || r.activity_enabled !== true
    || typeof r.activity_partial !== 'boolean' || !isCount(r.activity_until)
    || !isCount(r.timestamp) || !isCount(r.start) || r.start >= r.timestamp
    || r.activity_until !== Math.floor(r.timestamp / 300) * 300
    || !isCount(r.bucket) || !r.bucket || !isSample(r.unique) || !isSample(r.recent)
    || !Array.isArray(r.activity) || r.activity.length !== (r.timestamp - r.start) / r.bucket
    || !r.activity.every(isSample) || !Array.isArray(r.last_hour)
    || r.last_hour.length !== 12 || !r.last_hour.every(isSample)) return null
  const incomplete = r.activity_partial || r.activity.includes(null)
  return {
    start: r.activity_until - (r.timestamp - r.start), until: r.activity_until,
    incomplete, unique: r.unique, recent: r.recent,
    activity: r.activity, last_hour: r.last_hour,
  }
})
function sparkScale(values: (number | null)[]) {
  return Math.max(1, ...values.map(value => value ?? 0))
}
const registrationCurve = computed(() => {
  const r = report.value
  if (!r || !Array.isArray(r.registrations)) return []
  const curve = r.registrations
  // The server includes the starting balance before the first interval.
  if (curve.length < 2 || curve.length !== 1 + (r.timestamp - r.start) / r.bucket
    || curve[0] !== r.total - r.new || curve.at(-1) !== r.total
    || !curve.every((value, i) => isCount(value) && (!i || value >= curve[i - 1]!))) return []
  return curve
})
const bars = computed(() => {
  if (activity.value) return { name: w.value.users, color: 'purple', values: activity.value.activity }
  const curve = registrationCurve.value
  return { name: w.value.registrations, color: 'blue', values: curve.slice(1).map((count, i) => count - curve[i]!) }
})
const barLabels = computed(() => {
  const r = report.value
  if (!r) return []
  const start = activity.value?.start ?? r.start
  return bars.value.values.map((_, i) => time(start + i * r.bucket, span.value.endsWith('h')))
})
const peak = computed(()=>host.value?.cpu?.length ? Math.max(...host.value.cpu.map(p=>p[1])) : null)
const partial = computed(()=>report.value && ((api.value?.coverage??0)*30 < .98*(report.value.timestamp-report.value.start)))
const meters = computed(()=>{
  const h=host.value, s=w.value
  return [
    {name:s.cpu, color:'blue', value:atEnd(h?.cpu), caption:fmt(h?.cores)+' vCPU'},
    {name:s.ram,color:'purple',value:atEnd(h?.memory),caption:s.available+' '+gb(h?.available)+' '+s.of+' '+gb(h?.total)},
    {name:s.disk,color:'teal',value:h?.disk_size && h.disk_free!=null?100*(1-h.disk_free/h.disk_size):null,caption:s.free+' '+gb(h?.disk_free)+' '+s.of+' '+gb(h?.disk_size)},
  ]
})
const status=computed(()=>{
  const s=w.value
  if(!report.value || !host.value?.sampled_at || !api.value?.coverage)return busy.value?'…':s.error
  if((meters.value[2]?.value??0)>90)return s.low
  if(meters.value.some(m=>m.value!=null&&m.value>90))return s.high
  return s.okay
})
const kpis=computed(()=>{
  const r=report.value,s=w.value,a=activity.value
  return [
    {name:s.total, color:'blue',icon:peopleOutline,value:fmt(r?.total),note:r?'+'+fmt(r.new)+' '+s.new:'',spark:registrationCurve.value,scale:undefined,
      detail:r?[s.enabled+' · '+fmt(r.enabled),s.waiting+' · '+fmt(r.waiting),s.blocked+' · '+fmt(r.blocked)].join('    '):''},
    ...(a ? [
      {name:s.active+' '+period(span.value),color:'purple',icon:personOutline,value:fmt(a.unique),
        note:a.incomplete?(a.unique==null?s.incomplete:s.observed):a.unique==null?s.unknown:s.through+' '+time(a.until),
        spark:a.activity,scale:sparkScale(a.activity),detail:s.activity},
      {name:s.now,color:'teal',icon:pulseOutline,value:fmt(a.recent),
        note:a.recent==null?s.unknown:time(a.until-300)+' – '+time(a.until),
        spark:a.last_hour,scale:sparkScale(a.last_hour),detail:s.activity},
    ] : []),
    {name:s.latency,color:'amber',icon:timeOutline,value:api.value?.latency==null?'—':fmt(api.value.latency)+' '+s.ms,note:s.p95,spark:api.value?.latencies?.map(v=>Math.round(v[1])),scale:undefined,detail:s.time},
  ]
})
const errors=computed(()=>{
  const a=api.value
  if(a?.errors==null||a.requests==null)return '—'
  return fmt(a.errors)+(a.requests?' · '+fmt(100*a.errors/a.requests,2)+' %':'')
})

type Point = [number, number]
interface Overview {
  timestamp: number
  start: number
  step: number
  bucket: number
  total: number
  enabled: number
  waiting: number
  blocked: number
  new: number
  activity_enabled?: boolean
  activity_mode?: string | null
  activity_until?: number | null
  activity_partial?: boolean
  unique: number | null
  recent: number | null
  registrations: number[]
  activity: (number | null)[]
  last_hour: (number | null)[]
  sampled?: number
  host?: {
    cpu?: Point[], memory?: Point[], cores?: number | null
    available?: number | null, total?: number | null, disk_size?: number | null, disk_free?: number | null
    sampled_at?: number | null
  }
  api?: { requests?: number | null, errors?: number | null, latency?: number | null, latencies?: Point[], coverage?: number | null }
}

const span = ref('24h')
const report = shallowRef<Overview>()
const busy = ref(false)
const failed = ref(false)
let pending: AbortController | undefined
let timer: ReturnType<typeof setInterval>
async function load() {
  pending?.abort()
  const current = new AbortController()
  pending = current
  busy.value = true
  const deadline = setTimeout(() => current.abort(), 12000)
  try {
    const next = await authorized<Overview>('/api/v1/admin/monitoring?span=' + span.value, {
      signal: current.signal, cache: 'no-store',
    })
    if (pending !== current) return
    if (!isCount(next.total) || !isCount(next.new)) throw new Error('invalid_snapshot')
    report.value = next
    failed.value = false
  } catch {
    if (pending === current) { failed.value = true; report.value = undefined }
  } finally {
    clearTimeout(deadline)
    if (pending === current) busy.value = false
  }
}
function refreshVisible() { if (!document.hidden && !busy.value) void load() }
onMounted(() => {
  void load()
  timer = setInterval(refreshVisible, 30000)
  document.addEventListener('visibilitychange', refreshVisible)
})
watch(span, () => { report.value = undefined; void load() })
watch(() => Boolean(activity.value), () => { selected.value = -1 })
onBeforeUnmount(() => {
  clearInterval(timer)
  document.removeEventListener('visibilitychange', refreshVisible)
  pending?.abort()
  pending = undefined
})
</script>

<template>
  <div class="metrics" :aria-busy="busy">
    <div class="w-between metric-title">
      <div>
        <div class="w-flex"><h1>{{ w.title }}</h1><span class="status" :class="{normal:status===w.okay}" role="status">{{ status }}</span></div>
        <p v-if="report" class="muted">{{ w.updated }} {{ time(report.timestamp) }} <span v-if="partial">· {{ w.warming }}</span></p>
      </div>
      <div class="w-flex controls">
        <div class="period"><button v-for="p in periods" :key="p" :aria-pressed="span===p" @click="span=p">{{ period(p) }}</button></div>
        <button class="reload" :aria-label="w.refresh" :disabled="busy" @click="load"><IonIcon :icon="refreshOutline" /></button>
      </div>
    </div>
    <div v-if="failed" class="box" role="alert">{{ w.error }} · <button @click="load">{{ w.refresh }}</button></div>
    <div class="metrics-summary" :class="{ compact: !activity }">
      <button v-for="(k,i) in kpis" :key="k.name" class="box kpi" :style="{'--tone':'var(--'+k.color+')'}" :aria-expanded="selected===i" @click="selected=selected===i?-1:i">
        <span class="k-label"><IonIcon :icon="k.icon" />{{ k.name }}</span>
        <span class="w-between k-value"><b>{{ k.value }}</b>
          <template v-if="k.spark?.some(v => v !== null)">
            <span v-if="k.scale" class="activity-spark" aria-hidden="true">
              <span v-for="(value,j) in k.spark" :key="j">
                <i v-if="value === 0" class="zero" />
                <i v-else-if="value != null" :style="{height:100*value/k.scale+'%'}" />
              </span>
            </span>
            <MetricChart v-else :title="k.name" :series="[{ name:k.name,color:k.color,values:k.spark }]" :labels="k.spark.map((_,i)=>String(i))" small />
          </template>
        </span>
        <span class="muted">{{ k.note }}</span>
      </button>
    </div>
    <div v-if="selected>=0 && kpis[selected]?.detail" class="box detail" role="status">{{ kpis[selected]?.detail }}</div>
    <div class="metric-panels">
      <section class="box">
        <div class="w-between"><h2>{{ w.load }}</h2><span v-if="peak!=null" class="muted">{{ w.peak }} · {{ pct(peak) }}</span></div>
        <div class="legend"><button v-for="(s,i) in charts" :key="i" :aria-pressed="layers[i]" @click="toggle(i)"><i :style="{background:'var(--'+s.color+')'}"></i>{{ s.name }} <b>{{ pct(s.now) }}</b></button></div>
        <MetricChart v-if="host?.cpu?.length || host?.memory?.length" :labels="trendLabels" :series="series" :title="w.load" percent/>
        <div v-else class="nodata">{{ busy?'…':w.unknown }}</div>
      </section>
      <section class="box resources">
        <div class="w-between"><h2>{{ w.host }}</h2><span class="muted">{{ w.current }}</span></div>
        <div v-for="m in meters" :key="m.color">
          <div class="w-between">{{ m.name }}<b>{{ pct(m.value) }}</b></div>
          <div class="meter"><div :style="{width:Math.min(100,Math.max(0,m.value??0))+'%',background:'var(--'+((m.value??0)>90?'amber':m.color)+')'}"></div></div>
          <div class="muted">{{ m.value==null?w.unknown:m.caption }}</div>
        </div>
      </section>
      <section class="box usage">
        <div class="w-between"><h2>{{ bars.name }}</h2><span v-if="report" class="muted">{{ report.bucket===300?'5 '+w.minute:report.bucket===3600?period('1h'):'1 '+w.day }}</span></div>
        <div v-if="bars.values.some(v => v !== null)" class="usage-plot">
          <MetricChart :key="bars.name" :series="[bars]" :labels="barLabels" :title="bars.name" bar/>
          <div v-if="activity" class="zero-markers" aria-hidden="true">
            <span v-for="(value,i) in bars.values" :key="i"><i v-if="value === 0" class="zero" /></span>
          </div>
        </div>
        <div v-else class="nodata">{{ busy?'…':w.unknown }}</div>
        <p v-if="activity?.incomplete" class="muted">{{ w.incomplete }} · {{ w.observed }}</p>
        <p v-if="activity" class="muted">{{ w.activity }}</p>
      </section>
      <section class="box services">
        <div class="w-between"><h2>{{ w.services }}</h2><span class="muted">{{ period(span) }}</span></div>
        <div class="w-between">API<b :class="{green:report}">{{ report ? 'HTTP 200' : '—' }}</b></div>
        <div class="w-between">{{ w.db }}<b :class="{green:report}">{{ report ? w.up : '—' }}</b></div>
        <div class="w-between">{{ w.requests }}<b>{{ fmt(api?.requests) }}</b></div>
        <div class="w-between">{{ w.failures }}<b>{{ errors }}</b></div>
      </section>
    </div>
  </div>
</template>
<style scoped>
.metrics{display:grid;grid-template-columns:minmax(0,1fr);gap:15px;padding:24px 0;font-variant-numeric:tabular-nums}
.metrics .w-between,.metrics .w-flex{flex-wrap:wrap}
.metrics .metric-title{gap:12px}
.metric-title p{margin:5px 0 0}
.metrics b{font-weight:620;color:var(--ink)}
.metrics .status{font-size:12px;padding:5px 10px;border-radius:20px;color:var(--amber);background:color-mix(in srgb,currentColor 9%,var(--panel))}
.metrics .status.normal,.metrics .green{color:var(--good)}
.metrics .period,.metrics .reload,.metrics .box{background:var(--panel);border:1px solid var(--hair);border-radius:14px;box-shadow:0 2px 4px #10286504}
.metrics .period,.metrics .reload{padding:3px;display:flex;gap:3px;border-radius:11px}
.metrics .reload{width:39px;height:39px;font-size:17px}
.metrics .period button{min-height:31px;padding:0 12px;color:var(--sub);font-size:13px;font-weight:510}
.metrics .period button[aria-pressed=true]{background:#405ee5;color:white;font-weight:600}
.metrics-summary,.metric-panels{display:grid;gap:14px;grid-template-columns:repeat(4,minmax(0,1fr))}
.metrics-summary.compact{grid-template-columns:repeat(2,minmax(0,1fr))}
.metrics .box{padding:17px 19px;font-size:13px;min-width:0}
.metrics .kpi{display:grid;grid-template-columns:minmax(0,1fr);gap:7px;justify-content:stretch;text-align:left;padding:15px;overflow-wrap:anywhere;white-space:normal}
.metrics .kpi[aria-expanded=true],.metrics .kpi:hover{border-color:var(--tone)}
.metrics .detail{white-space:pre-wrap;line-height:1.55}
.k-label{color:var(--sub);display:flex;align-items:center;gap:8px;font-weight:520}
.k-label ion-icon{font-size:18px;color:var(--tone);background:color-mix(in srgb,var(--tone) 10%,var(--panel));border-radius:9px;padding:6px;flex-shrink:0}
.metrics .kpi .k-value{width:100%;gap:3px;flex-wrap:nowrap}
.k-value b{font-size:clamp(22px,3vw,32px);letter-spacing:-.04em;overflow-wrap:anywhere}
.k-value .chart{flex-shrink:1}
.activity-spark{display:flex;width:42%;height:34px;min-width:0;color:var(--tone)}
.activity-spark span,.zero-markers span{display:flex;flex:1;align-items:flex-end;justify-content:center;min-width:0}
.activity-spark i{width:74%;min-height:4px;border-radius:2px 2px 0 0;background:currentColor}
.activity-spark .zero,.zero-markers .zero{width:5px;height:5px;max-width:90%;min-height:0;border-radius:50%;background:currentColor}
.activity-spark .zero{width:3px;height:3px}
.metrics .muted,.nodata{font-size:12px;color:var(--sub);font-weight:400}
.metric-panels{grid-template-columns:minmax(0,1.72fr) minmax(285px,1fr)}
.resources,.services{display:flex;flex-direction:column;justify-content:space-between;gap:16px}
.services>div+div{padding-top:10px;border-top:1px solid var(--hair);color:var(--sub)}
.meter{height:8px;border-radius:6px;background:var(--track);margin:7px 0}
.meter div{height:100%;border-radius:inherit}
.metrics .legend{display:flex;flex-wrap:wrap;gap:15px;margin:9px 0}
.metrics .legend button{color:var(--sub);font-size:12px;min-height:24px}
.legend i{width:9px;height:9px;border-radius:50%}
.legend button[aria-pressed=false]{text-decoration:line-through;opacity:.65}
.usage-plot{position:relative;margin-top:12px}
.usage .chart{height:155px}
/* MetricChart's category slots start 41px from the left and end 20px from the right. */
.zero-markers{display:flex;position:absolute;inset:auto 20px 28px 41px;color:var(--purple);pointer-events:none;transform:translateY(50%)}
.usage p{margin:8px 0 0;line-height:1.45}
.usage h2{overflow-wrap:anywhere}
.nodata{display:grid;place-items:center;min-height:145px}
@media(max-width:850px){
.metrics-summary{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.metric-panels{grid-template-columns:minmax(0,1fr)}
.resources{grid-row:1}
.metrics .period button{flex:1;padding:0 6px}
}
@media(max-width:520px){
.metrics{gap:10px;padding-top:16px}
.controls{width:100%}.period{flex:1}
.metrics .kpi{padding:11px;font-size:12px}
.metrics .k-label{gap:5px}
.k-label ion-icon{font-size:15px;padding:4px}
.metrics .muted{font-size:11.5px}
}
@media(pointer:coarse){.metrics .period button,.metrics .legend button,.metrics .reload{min-height:44px}}
</style>
