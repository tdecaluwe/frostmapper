// Model–View–Intent, minimal: views dispatch intents, effects turn intents
// and outside events into results (and side effects), and a pure reducer
// folds every action into the next state. Views only render state.
export function createStore(reducer,initialState,effects=[]){
 let state=initialState
 const listeners=new Set()
 const store={
  getState:()=>state,
  subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener)},
  dispatch(action){
   state=reducer(state,action)
   for(const listener of listeners)listener(state,action)
   for(const effect of effects)effect(action,store)
  }
 }
 return store
}
