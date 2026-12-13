<script setup lang="ts">
import { streakView } from '@/platform/web/streakView'
import { computed } from 'vue'
import CharacterQuickStats from '@/components/game/CharacterQuickStats.vue'
import InventoryShopPanel from '@/components/game/InventoryShopPanel.vue'
import StreakBadge from '@/components/projects/StreakBadge.vue'
import type { AccountGameBase } from '@/cloud/gameCodec'
import { progressMicros } from '@/cloud/progressCodec'
import type { GameInventory } from '@/types/game'
import { useLocaleStore } from '@/stores/locale'
const props=defineProps<{day?: string; value:AccountGameBase; view?: string; interactiveInventory?: boolean}>()
const locale=useLocaleStore(),t=locale.translate
const number=(amount:string)=>locale.formatNumber(Number(progressMicros(amount))/1e6,2)
const inventory=computed<GameInventory>(()=>{
 const categories=new Map<string,GameInventory['categories'][number]>()
 for(const item of props.value.inventory){
  let category=categories.get(item.category)
  if(!category){category={key:item.category,name:item.category,items:[]};categories.set(item.category,category)}
  category.items.push({id:JSON.stringify([item.category,item.item_id]),key:item.item_id,category:item.category,name:item.item_id,description:null,count:item.count,
    buy:false,sellable:false,usable:false,known:false})
 }
 return {categories:[...categories.values()]}
})
const skills=[['productivity','Продуктивность'],['profitability','Доходность'],['endurance','Выносливость']] as const
const coefficients=computed(()=>[['Монеты',props.value.coin_coefficient],['Опыт',props.value.experience_coefficient],['Восстановление',props.value.health_recovery_coefficient]] as const)
const status = computed(() => streakView(props.value.global_streak, props.day).status)
</script>
<template>
  <section data-testid="cloud-account-game">
    <CharacterQuickStats v-if="view && view !== 'all' && view !== 'overview'" cloud
      :profile="{ level: value.level, coins: Number(value.coins), health: Number(value.health), max_health: Number(value.max_health),
        inspiration: Number(value.inspiration), max_inspiration: 100 }" />
    <template v-if="!view || view === 'all' || view === 'overview'">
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
    <template v-if="!view || view === 'all' || view === 'growth'">
    <h5>{{ t('Навыки') }}</h5>
    <dl><template v-for="[key,label] in skills" :key="key"><dt>{{ t(label) }}</dt><dd>{{ value.skills[key] }}</dd></template></dl>
    <details><summary>{{ t('Подробные коэффициенты') }}</summary><dl><template v-for="[label,amount] in coefficients" :key="label"><dt>{{ t(label) }}</dt><dd>{{ number(amount) }}</dd></template></dl></details>
    </template>
    <template v-if="!view || view === 'all' || view === 'overview'">
    <dl><dt>{{ t('Использовано заморозок') }}</dt><dd data-testid="cloud-account-freezes">{{ value.global_streak.freezes }}</dd></dl>
    <StreakBadge data-testid="cloud-account-streak" :length="value.global_streak.history.length" :max-length="value.global_streak.maximum" :status="status" scope="global" show-max />
    </template>
    <div v-if="!view || view === 'all' || (view === 'inventory' && !interactiveInventory)" data-testid="cloud-game-inventory"><InventoryShopPanel :inventory="inventory" :shop="{categories:[],custom_awards:{items:[]}}" :busy="false" view="inventory" :can-open-credit="false" read-only /></div>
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
