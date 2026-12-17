<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { init, use, type ECharts } from 'echarts/core'
import { LineChart, BarChart } from 'echarts/charts'
import { TooltipComponent, GridComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
use([LineChart, BarChart, GridComponent, TooltipComponent, CanvasRenderer])

const props = defineProps<{
  series: {name: string, color: string, values: (number | null)[]}[]
  labels: string[], title: string, bar?: boolean, small?: boolean, percent?: boolean
}>()
const mount = ref<HTMLDivElement>()
let chart: ECharts | undefined
let observer: ResizeObserver | undefined
let theme: MutationObserver | undefined
function paint() {
  if (!mount.value || !chart || !mount.value.clientWidth) return
  const css = getComputedStyle(mount.value)
  const color = (key: string) => css.getPropertyValue('--' + key).trim()
  const labels = props.labels
  const interval = Math.max(0, Math.ceil(labels.length / Math.max(2, Math.floor(mount.value.clientWidth / 88))) - 1)
  chart.resize()
  chart.setOption({
    animation: false,
    grid: props.small ? {top: 2, left: 1, right: 1, bottom: 1} : {top: 12, left: 41, right: 20, bottom: 28},
    tooltip: {
      show: !props.small, trigger: 'axis', confine: true, renderMode: 'richText',
      backgroundColor: color('panel'), borderColor: color('hair'), textStyle: {color:color('ink'), fontSize:12},
      valueFormatter: (v: number | null) => v == null ? '—' : v + (props.percent ? ' %' : ''),
    },
    xAxis: {
      type: 'category', data: labels, show: !props.small, boundaryGap: !!props.bar,
      axisTick: {show:false}, axisLine: {show:false},
      axisLabel: { interval, color: color('sub'), fontSize:11, hideOverlap:true },
    },
    yAxis: {
      type:'value', show:!props.small, scale:!!props.small, min: props.small ? undefined : 0,
      max:props.percent ? 100 : undefined, splitNumber:4, interval:props.percent ? 25 : undefined, minInterval:1,
      axisLabel:{color:color('sub'),fontSize:11,formatter: props.percent ? '{value}%' : '{value}'},
      splitLine: {lineStyle:{color:color('hair'),type:'dashed'}},
    },
    series:props.series.map(s=>({
      name:s.name, data:s.values, type:props.bar?'bar':'line',
      color:color(s.color), itemStyle:{borderRadius:[4,4,0,0]},
      showSymbol:!props.small && s.values.filter(v=>v!=null).length<3, symbolSize:6,
      smooth:.18, barMaxWidth:45, lineStyle:{width:props.small?1.7:2.2},
      areaStyle:props.bar?undefined:{opacity:.12}, silent:!!props.small,
    })),
  }, true)
}
watch(()=>[props.series,props.labels],paint,{flush:'post'})
onMounted(()=>{
  const el=mount.value!
  chart=init(el)
  observer=new ResizeObserver(paint)
  observer.observe(el)
  theme=new MutationObserver(paint)
  theme.observe(el.closest('.admin-console') ?? document.documentElement,{attributes:true})
  paint()
})
onBeforeUnmount(()=>{observer?.disconnect();theme?.disconnect();chart?.dispose()})
</script>
<template><div ref="mount" class="chart" :class="{small}" :aria-hidden="small" :aria-label="small ? undefined : title" role="img"></div></template>
<style scoped>
.chart {width:100%;height:207px;min-width:0}
.chart.small {width:42%;height:34px}
</style>
