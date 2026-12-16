// USD, feet, US gallons. Labor hours are total crew person-hours.
export function estimate(rooms, options) {
 const {coverage=350, waste=0.1, paintPrice=60, laborRate=50, supplies=0, margin=0.25}=options;
 if (![coverage,waste,paintPrice,laborRate,supplies,margin].every(Number.isFinite)||coverage<=0||waste<0||paintPrice<0||laborRate<0||supplies<0||margin<0||margin>=1) throw new Error('Invalid estimate settings');
 let area=0, coatedArea=0, hours=0;
 for(const r of rooms){
 const {length,width,height,openings=0,coats=2,ceiling=false,laborHours=0}=r;
 if(![length,width,height,openings,coats,laborHours].every(Number.isFinite)||length<=0||width<=0||height<=0||openings<0||coats<1||!Number.isInteger(coats)||laborHours<0) throw new Error('Invalid room');
 const walls=2*(length+width)*height;
 if(openings>walls) throw new Error('Openings exceed wall area');
 const surface=walls-openings+(ceiling?length*width:0);
 area+=surface;coatedArea+=surface*coats;hours+=laborHours;
 }
 const gallons=Math.ceil(coatedArea*(1+waste)/coverage);
 const materials=gallons*paintPrice, labor=hours*laborRate;
 const cost=materials+labor+supplies, quote=Math.round(cost/(1-margin)*100)/100;
 return {area,gallons,hours,materials,labor,cost,quote,profit:quote-cost};
}
