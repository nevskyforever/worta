import { mount,flushPromises } from '@vue/test-utils'
import { createPinia,setActivePinia } from 'pinia'
import { describe,it,expect,vi } from 'vitest'
import { useCloudSessionStore } from '@/stores/cloudSession'
import ContentNoteAuthorityPanel from './ContentNoteAuthorityPanel.vue'
function setup(){
 const pinia=createPinia();setActivePinia(pinia);const cloud=useCloudSessionStore()
 cloud.noteAuthority.p={state:'content_local',activated:false,candidates:[]}
 const begin=vi.spyOn(cloud,'beginNotes').mockResolvedValue()
 const wrapper=mount(ContentNoteAuthorityPanel,{props:{projectId:'p'},global:{plugins:[pinia]}})
 return {cloud,begin,wrapper}
}
describe('explicit Note publication',()=>{
 it('opening never publishes; a click starts the selected project migration',async()=>{
  const h=setup();expect(h.begin).not.toHaveBeenCalled()
  await h.wrapper.findAll('button').find(b=>b.text()==='Опубликовать заметки')!.trigger('click');await flushPromises()
  expect(h.begin).toHaveBeenCalledWith('p');h.wrapper.unmount()
 })
})
