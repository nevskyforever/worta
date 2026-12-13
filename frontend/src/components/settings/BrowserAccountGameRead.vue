<script setup lang="ts">
import { questView, type QuestAction } from '@/cloud/gameQuests'
import AwardsBankPanel from '@/components/game/AwardsBankPanel.vue'
import { awardView, nextAwardId, type AwardAction } from '@/cloud/gameAwards'
import { itemPresentation } from '@/platform/web/itemPresentation'
import { streakView } from '@/platform/web/streakView'
import {computed,ref,watch} from 'vue'
import {bankView, previewBank, type BankOperation, type BankRequest} from '@/cloud/gameBank'
import {useNotificationsStore} from '@/stores/notifications'
import ChallengesPanel from '@/components/game/ChallengesPanel.vue'
import catalog from '@/cloud/weeklyChallenges.json'
import GrowthPanel from '@/components/game/GrowthPanel.vue'
import CabinetPanel from '@/components/game/CabinetPanel.vue'
import { cabinetProjection } from '@/platform/web/cabinetProjection'
import GameOverview from '@/components/game/GameOverview.vue'
import CharacterQuickStats from '@/components/game/CharacterQuickStats.vue'
import InventoryShopPanel from '@/components/game/InventoryShopPanel.vue'
import StreakBadge from '@/components/projects/StreakBadge.vue'
import type { AccountGameBase } from '@/cloud/gameCodec'
import { progressMicros } from '@/cloud/progressCodec'
import type { GameInventory, GameSkills } from '@/types/game'
import { useLocaleStore } from '@/stores/locale'
const props=defineProps<{ weeklyWritable?: boolean; bankWritable?: boolean; questsWritable?: boolean; awardsWritable?: boolean; surgeWritable?: boolean; skillsWritable?: boolean; hideStreak?: boolean; day?: string; value:AccountGameBase; view?: string; interactiveInventory?: boolean; inventoryCategory?: string}>()
const inspiration = computed(() => ({
  abilities: [{
    key: 'creative_surge', name: 'Творческий импульс', description: '+25% к следующей записи.',
    cost: 30, bonus: 0.25, active: Number(props.value.writing_bonus) > 0,
  }],
}))
const weekly = computed(() => {
  const selected = props.value.weekly
  const definition = catalog.find(item => item.key === selected?.key)
  return {catalog, current: selected && definition
    ? {...definition, ...selected, progress:Number(selected.progress)} : null}
})
const emit = defineEmits<{ weekly:[key:string]; bank:[action: BankRequest]; quest:[action: QuestAction]; award: [action: AwardAction]; activateSurge: []; increaseSkill: [id: string]; inventoryCategory: [category: string] }>()
const quests = computed(() => questView(props.value.active_quests))
const awards = computed(() => awardView(props.value))
function saveAward(id: string | null, name: string, price: number, inflation: boolean) {
  emit('award', { kind:'award', operation:id ? 'update' : 'create', item:{
    id:id ?? nextAwardId(props.value), name, tenths:Math.round(price*10), inflation,
  } })
}
const locale=useLocaleStore(),t=locale.translate
const number=(amount:string)=>locale.formatNumber(Number(progressMicros(amount))/1e6,2)
const bank = computed(() => bankView(props.value))
const bankPreview = ref<ReturnType<typeof previewBank> | null>(null)
const notifications = useNotificationsStore()
watch(() => props.value, () => { bankPreview.value = null })
function bankAction(operation: BankOperation, amount = 0, days = 0, flag = false) {
  if (!props.bankWritable) return
  const cost = operation === 'repay' ? bank.value.credit?.remaining ?? 0
    : ['deposit','top_up','pay'].includes(operation) ? amount : 0
  if (cost > Number(props.value.coins)) {
    notifications.error(t('Недостаточно монет. Нужно: {0}',{0:locale.formatNumber(cost,1)}))
    return
  }
  const deposit = props.value.bank?.deposit
  if (operation === 'withdraw' && !flag && deposit && Date.now() < Date.parse(deposit.opened)+deposit.days*86400000) {
    notifications.error(t('Срок вклада еще не наступил'))
    return
  }
  emit('bank',{kind:'bank',operation,tenths:Math.round(amount*10),days,flag})
}
const inventory=computed<GameInventory>(()=>{
 const categories=new Map<string,GameInventory['categories'][number]>()
 if (props.view === 'inventory') {
   for (const key of ['Зелья', 'Предметы', 'Парфюм']) categories.set(key, {key, name: key, items: []})
 }
 for(const item of props.value.inventory){
  let category=categories.get(item.category)
  if(!category){category={key:item.category,name:item.category,items:[]};categories.set(item.category,category)}
  category.items.push({id:JSON.stringify([item.category,item.item_id]),key:item.item_id,category:item.category,...itemPresentation(item.item_id),count:item.count,
    buy:false,sellable:false,usable:false})
 }
 return {categories:[...categories.values()]}
})
const manuscripts = computed(() => cabinetProjection(props.value.cabinet))
const skills=[['productivity','Продуктивность'],['profitability','Доходность'],['endurance','Выносливость']] as const
const coefficients=computed(()=>[['Монеты',props.value.coin_coefficient],['Опыт',props.value.experience_coefficient],['Восстановление',props.value.health_recovery_coefficient]] as const)
// Same projection as game.rs::skills_projection.
const growthSkills = computed<GameSkills>(() => {
  const targets = { productivity: 'exp', profitability: 'coins', endurance: 'health_recovery' }
  const account = props.value
  return {
    available_points: account.available_skill_points,
    points_per_level: 2,
    items: skills.map(([key, name]) => ({
      key, name, target: targets[key], points: account.skills[key], bonus: account.skills[key] * 0.25,
    })),
    coefficients: ([
      ['coins', account.coin_coefficient],
      ['exp', account.experience_coefficient],
      ['health_recovery', account.health_recovery_coefficient],
    ] as const).map(([key, amount]) => ({
      name: key, key, description: '', value: Number(amount), base_value: Number(amount),
    })),
  }
})
const status = computed(() => streakView(props.value.global_streak, props.day).status)
const profile = computed(() => {
  const account = props.value
  return {
    level: account.level, coins: Number(account.coins), experience: Number(account.experience),
    next_level_experience: account.level < 99 ? 8000 * account.level ** 2 : null,
    health: Number(account.health), max_health: Number(account.max_health),
    inspiration: Number(account.inspiration), max_inspiration: 100,
    pending_bonuses: { writing: Number(account.writing_bonus) },
  }
})
const freezes = computed(() => ({
  inventory_count: props.value.inventory.find(item =>
    item.category === 'Предметы' && item.item_id === 'Заморозка')?.count ?? 0,
  global_available: false, projects: [],
}))
</script>
<template>
  <section data-testid="cloud-account-game">
    <CharacterQuickStats v-if="view && view !== 'all' && view !== 'overview'" cloud
      :profile="profile" />
    <GameOverview v-if="view === 'overview'" cloud :profile="profile" :bank="bank" :streak-freezes="freezes" :busy="false" />
    <template v-if="!view || view === 'all'">
    <h4>{{ t('Параметры персонажа') }}</h4>
    <div class="resource-grid">
      <article class="resource-card">
        <p>{{ t('Уровень') }}</p><strong data-testid="cloud-game-level">{{ value.level }}</strong>
        <small>{{ t('Опыт') }} · <span data-testid="cloud-game-experience">{{ number(value.experience) }}</span></small>
      </article>
      <article class="resource-card">
        <p>{{ t('Монеты') }}</p><strong data-testid="cloud-game-coins">{{ number(value.coins) }}</strong>
      </article>
      <article class="resource-card">
        <p>{{ t('Здоровье') }}</p><strong>{{ number(value.health) }}/{{ number(value.max_health) }}</strong>
        <progress :value="Number(value.health)" :max="Number(value.max_health) || 1" :aria-label="t('Здоровье')" />
      </article>
      <article class="resource-card">
        <p>{{ t('Вдохновение') }}</p><strong>{{ number(value.inspiration) }}</strong>
      </article>
      <article class="resource-card">
        <p>{{ t('Доступно очков навыков') }}</p><strong>{{ value.available_skill_points }}</strong>
      </article>
    </div>
    </template>
    <AwardsBankPanel v-if="view === 'bank'" view="bank" :awards="awards" :bank="bank"
      :busy="!bankWritable" :preview="bankPreview"
      @preview-bank="bankPreview=previewBank($event,Number(value.coins))"
      @open-credit="(amount,days) => bankAction('credit',amount,days)"
      @open-deposit="(amount,days,interest) => bankAction('deposit',amount,days,interest)"
      @pay-credit="bankAction('repay')" @repay-credit="bankAction('repay')"
      @partial-repay="bankAction('pay',$event)" @top-up-deposit="bankAction('top_up',$event)"
      @withdraw-deposit="bankAction('withdraw',0,0,$event)" @process-bank="bankAction('process')" />
    <AwardsBankPanel v-if="view === 'awards'" view="awards" :awards="awards" :preview="null" :busy="!awardsWritable"
      @create-award="(name, price, inflation) => saveAward(null, name, price, inflation)"
      @update-award="saveAward"
      @delete-award="id => emit('award', {kind:'award',operation:'delete',id})"
      @buy-award="(id,count) => emit('award', {kind:'award',operation:'buy',id,count})"
      @sell-award="(id,count) => emit('award', {kind:'award',operation:'sell',id,count})"
      @use-award="(id,count) => emit('award', {kind:'award',operation:'use',id,count})" />
    <CabinetPanel v-if="view === 'cabinet'" :manuscripts="manuscripts" />
    <!-- Only the default empty daily snapshot is admitted by game_projection.rs. -->
    <ChallengesPanel v-if="view === 'challenges'" :weekly="weekly" :busy="!weeklyWritable"
      :daily="{current:null, options:[], history:[], change_cost:15}" :inspiration="Number(value.inspiration)"
      @start-weekly="$emit('weekly',$event)" />
    <GrowthPanel v-if="view === 'growth'" :skills="growthSkills" :level="value.level"
      :quests="quests" :quests-busy="!questsWritable"
      @start-quest="id => emit('quest', {kind:'quest', id, start:true})"
      @abandon-quest="id => emit('quest', {kind:'quest', id, start:false})"
      :inspiration="inspiration" :inspiration-busy="!surgeWritable"
      @activate-inspiration="$event === 'creative_surge' && $emit('activateSurge')"
      :inspiration-points="profile.inspiration" :busy="!skillsWritable" @increase-skill="$emit('increaseSkill', $event)" />
    <template v-if="!view || view === 'all'">
    <h5>{{ t('Навыки') }}</h5>
    <dl><template v-for="[key,label] in skills" :key="key"><dt>{{ t(label) }}</dt><dd>{{ value.skills[key] }}</dd></template></dl>
    <details><summary>{{ t('Подробные коэффициенты') }}</summary><dl><template v-for="[label,amount] in coefficients" :key="label"><dt>{{ t(label) }}</dt><dd>{{ number(amount) }}</dd></template></dl></details>
    </template>
    <template v-if="!view || view === 'all' || view === 'overview'">
    <dl><dt>{{ t('Использовано заморозок') }}</dt><dd data-testid="cloud-account-freezes">{{ value.global_streak.freezes }}</dd></dl>
    <StreakBadge v-if="!hideStreak" data-testid="cloud-account-streak" :length="value.global_streak.history.length" :max-length="value.global_streak.maximum" :status="status" scope="global" show-max />
    </template>
    <div v-if="!view || view === 'all' || (view === 'inventory' && !interactiveInventory)" data-testid="cloud-game-inventory"><InventoryShopPanel :inventory="inventory" :shop="{categories:[],custom_awards:{items:[]}}" :busy="false" view="inventory"
      :initial-inventory-category="inventoryCategory" @inventory-category="$emit('inventoryCategory', $event)"
      :can-open-credit="false" read-only /></div>
  </section>
</template>

<style scoped src="../game/resource-cards.css"></style>
<style scoped>
.resource-grid { grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); }
progress { width: 100%; height: .55rem; }

section { display: grid; gap: var(--nf-space-3); }
h4, h5, dl { margin: 0; }
dl { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--nf-space-2) var(--nf-space-4); font-variant-numeric: tabular-nums; }
dd { margin: 0; font-weight: 650; }
dt { color: var(--nf-color-text-muted); }
summary { cursor: pointer; }
</style>
